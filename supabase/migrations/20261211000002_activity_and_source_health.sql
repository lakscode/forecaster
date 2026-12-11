-- 1. Activity score per company: stories in the last 7 days against the company's usual week.
-- 2. Source health per channel: when it last worked, its error rate and what it found, from the run history.

-- ======================================================================== activity
-- One row per company (on one watchlist, or all). A story counts once however many outlets carried it
-- (mentions without a story count on their own), and stories Claude set aside as not deals don't count.
--   this_week:    stories in the last 7 days
--   usual_week:   average stories per week over up to 8 weeks before that
--   history_weeks: weeks of history behind usual_week, limited by when the company was added and by the
--                 retention setting (older mentions are deleted)
--   score:        (this_week + 1) / (usual_week + 1); 1 = as usual, 3 = three times busier
--   level:        spike (3+ stories and score >= 2.5), up (2+ stories and score >= 1.5),
--                 quiet (none this week but usually 1+), new (under 2 weeks of history), else normal
create or replace function public.company_activity(p_watchlist_id bigint default null)
returns table (keyword_id bigint, term text, this_week int, usual_week numeric, history_weeks int, score numeric, level text)
language sql stable security invoker set search_path = '' as $$
  with settings as (
    select coalesce((select retention_days from public.app_settings where id = 1), 0) as retention_days
  ),
  co as (
    select k.id, k.term,
      -- History starts at the latest of: 9 weeks ago, when the company was added, the retention cutoff.
      greatest(now() - interval '63 days', k.created_at,
        case when st.retention_days > 0 then now() - make_interval(days => st.retention_days) else '-infinity'::timestamptz end
      ) as history_start
    from public.keywords k, settings st
    where k.kind = 'company'
      and (p_watchlist_id is null or exists (
        select 1 from public.watchlist_companies wc where wc.keyword_id = k.id and wc.watchlist_id = p_watchlist_id))
  ),
  ev as (
    select m.keyword_id, coalesce(m.story_id, -m.id) as sid, min(m.ts) as ts
    from public.mentions m
    join co on co.id = m.keyword_id
    where m.ts >= co.history_start
      and not exists (select 1 from public.stories s where s.id = m.story_id and s.relevant = false)
    group by 1, 2
  ),
  agg as (
    select co.id, co.term,
      count(ev.sid) filter (where ev.ts >= now() - interval '7 days')::int as this_week,
      count(ev.sid) filter (where ev.ts < now() - interval '7 days')::int as before,
      least(8, greatest(0, floor(extract(epoch from (now() - interval '7 days' - co.history_start)) / 604800)))::int as weeks
    from co left join ev on ev.keyword_id = co.id
    group by co.id, co.term, co.history_start
  ),
  scored as (
    select a.*, case when a.weeks > 0 then round(a.before::numeric / a.weeks, 2) else 0 end as usual
    from agg a
  )
  select s.id, s.term, s.this_week, s.usual, s.weeks,
    round((s.this_week + 1) / (s.usual + 1), 2) as score,
    case
      when s.weeks < 2 then 'new'
      when s.this_week >= 3 and (s.this_week + 1) / (s.usual + 1) >= 2.5 then 'spike'
      when s.this_week >= 2 and (s.this_week + 1) / (s.usual + 1) >= 1.5 then 'up'
      when s.this_week = 0 and s.usual >= 1 then 'quiet'
      else 'normal'
    end as level
  from scored s
  order by 6 desc, s.term;
$$;
revoke execute on function public.company_activity(bigint) from public, anon;
grant execute on function public.company_activity(bigint) to authenticated, service_role;

-- ======================================================================== source health
-- Per channel, from runs.summary ({source: {new, errors[], deferred?, searches?, failed?}}) and mentions:
--   last_ok_at / last_error_at / last_error: over all runs
--   runs, searches, failed, runs_with_errors, new_mentions, deferred: runs in the last p_days
--   mentions, stories: collected in the last p_days
-- searches/failed are recorded by the collect function from this release on; for older runs a channel counts
-- as having worked in a run when it had no error there (or found something).
create or replace function public.source_health(p_days int default 30)
returns jsonb language sql stable security invoker set search_path = '' as $$
  with s as (
    select r.started_at, e.key as source, e.value as v,
      jsonb_array_length(coalesce(e.value->'errors', '[]')) as n_errors,
      coalesce((e.value->>'searches')::int, 0) as searches,
      coalesce((e.value->>'failed')::int, 0) as failed,
      e.value ? 'searches' as counted
    from public.runs r, jsonb_each(r.summary) e
    where r.status <> 'running' and e.key <> '_run' and jsonb_typeof(e.value) = 'object'
  ),
  w as (
    select s.*,
      case when s.counted then s.searches > s.failed
           else (s.n_errors = 0 and coalesce((s.v->>'deferred')::int, 0) = 0) or coalesce((s.v->>'new')::int, 0) > 0 end as worked
    from s
  ),
  ever as (
    select source, max(started_at) filter (where worked) as last_ok_at, max(started_at) filter (where n_errors > 0) as last_error_at
    from w group by source
  ),
  latest_error as (
    select distinct on (source) source, v->'errors'->>0 as last_error
    from w where n_errors > 0 order by source, started_at desc
  ),
  period as (
    select source, count(*)::int as runs, sum(searches)::int as searches, sum(failed)::int as failed,
      count(*) filter (where n_errors > 0)::int as runs_with_errors,
      sum(coalesce((v->>'new')::int, 0))::int as new_mentions,
      sum(coalesce((v->>'deferred')::int, 0))::int as deferred
    from w where started_at >= now() - make_interval(days => greatest(1, coalesce(p_days, 30)))
    group by source
  ),
  found as (
    select source, count(*)::int as mentions, count(distinct coalesce(story_id, -id))::int as stories
    from public.mentions where fetched_at >= now() - make_interval(days => greatest(1, coalesce(p_days, 30)))
    group by source
  ),
  keys as (select source from ever union select source from found)
  select coalesce(jsonb_agg(jsonb_build_object(
    'source', k.source,
    'last_ok_at', e.last_ok_at, 'last_error_at', e.last_error_at, 'last_error', le.last_error,
    'runs', coalesce(p.runs, 0), 'searches', coalesce(p.searches, 0), 'failed', coalesce(p.failed, 0),
    'runs_with_errors', coalesce(p.runs_with_errors, 0), 'new_mentions', coalesce(p.new_mentions, 0),
    'deferred', coalesce(p.deferred, 0),
    'mentions', coalesce(f.mentions, 0), 'stories', coalesce(f.stories, 0)
  ) order by k.source), '[]')
  from keys k
  left join ever e using (source)
  left join latest_error le using (source)
  left join period p using (source)
  left join found f using (source);
$$;
revoke execute on function public.source_health(int) from public, anon;
grant execute on function public.source_health(int) to authenticated, service_role;
