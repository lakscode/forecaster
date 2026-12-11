-- Stories: the same news reported by several outlets is grouped into one story per company, and Claude
-- sorts each story (is it really about a deal? what kind, which stage, how much, with whom).
--
-- mentions.story_id links each collected item to its story. The Edge Function decides the grouping
-- (supabase/functions/_shared/stories.ts) and writes it with assign_stories(); Claude's verdicts are written
-- with save_triage(). Members only read stories. Mentions collected before this migration have no story
-- until "Sort recent stories" (Settings) groups them.

create table public.stories (
  id              bigint generated always as identity primary key,
  keyword_id      bigint not null references public.keywords (id) on delete cascade,
  headline        text not null default '',
  first_seen_at   timestamptz not null default now(),
  last_seen_at    timestamptz not null default now(),
  mention_count   int not null default 0,
  source_count    int not null default 0,
  -- AI triage. pending: not sorted yet (retried up to 3 times); done; failed: gave up.
  triage_status   text not null default 'pending' check (triage_status in ('pending', 'done', 'failed')),
  triage_attempts int not null default 0,
  triage_error    text not null default '',
  triaged_at      timestamptz,
  triage_model    text not null default '',
  relevant        boolean,            -- null until sorted
  deal_type       text not null default '',
  stage           text not null default '',
  counterparty    text not null default '',
  amount          text not null default '',
  summary         text not null default '',
  created_at      timestamptz not null default now()
);
create index stories_keyword_idx on public.stories (keyword_id, last_seen_at desc);
create index stories_pending_idx on public.stories (last_seen_at desc) where triage_status = 'pending';

alter table public.stories enable row level security;
create policy "members read stories" on public.stories for select to authenticated using ((select public.is_member()));
revoke all on public.stories from anon, authenticated;
grant select on public.stories to authenticated;
grant select, insert, update, delete on public.stories to service_role;

alter table public.mentions add column story_id bigint references public.stories (id) on delete set null;
create index mentions_story_idx on public.mentions (story_id);
-- Members still update only starred / is_read (grant from the init migration); story_id is written by the function.

-- ======================================================================== story bookkeeping
-- Recount a story's mentions, outlets and first/last dates.
create or replace function public.refresh_stories(p_ids bigint[])
returns void language sql volatile security invoker set search_path = '' as $$
  update public.stories s
  set mention_count = c.n, source_count = c.outlets, first_seen_at = c.first_ts, last_seen_at = c.last_ts
  from (
    select m.story_id, count(*)::int as n,
           count(distinct coalesce(nullif(m.source_name, ''), m.source))::int as outlets,
           min(m.ts) as first_ts, max(m.ts) as last_ts
    from public.mentions m
    where m.story_id = any (p_ids)
    group by m.story_id
  ) c
  where s.id = c.story_id;
$$;
revoke execute on function public.refresh_stories(bigint[]) from public, anon, authenticated;
grant execute on function public.refresh_stories(bigint[]) to service_role;

-- Apply a grouping plan in one transaction.
--   p_join: [{"mention_id", "story_id"}]                 mentions that join an existing story
--   p_new:  [{"keyword_id", "headline", "mention_ids"}]  new stories, in order
-- Returns the new stories' ids in the same order as p_new.
create or replace function public.assign_stories(p_join jsonb default '[]', p_new jsonb default '[]')
returns bigint[] language plpgsql volatile security invoker set search_path = '' as $$
declare
  g record;
  v_id bigint;
  v_new bigint[] := '{}';
  v_touched bigint[];
begin
  update public.mentions m set story_id = (j->>'story_id')::bigint
  from jsonb_array_elements(coalesce(p_join, '[]')) j
  where m.id = (j->>'mention_id')::bigint;
  v_touched := array(select distinct (j->>'story_id')::bigint from jsonb_array_elements(coalesce(p_join, '[]')) j);

  for g in select e.value, e.ord from jsonb_array_elements(coalesce(p_new, '[]')) with ordinality as e(value, ord) order by e.ord loop
    insert into public.stories (keyword_id, headline)
    values ((g.value->>'keyword_id')::bigint, left(coalesce(g.value->>'headline', ''), 500))
    returning id into v_id;
    update public.mentions set story_id = v_id
    where id in (select x.v::bigint from jsonb_array_elements_text(g.value->'mention_ids') as x(v));
    v_new := v_new || v_id;
  end loop;

  perform public.refresh_stories(v_touched || v_new);
  return v_new;
end;
$$;
revoke execute on function public.assign_stories(jsonb, jsonb) from public, anon, authenticated;
grant execute on function public.assign_stories(jsonb, jsonb) to service_role;

-- When mentions are deleted (retention, "Clear collected data", a deleted company), drop stories left
-- with no mentions and recount the rest. Security definer: members may delete mentions but not stories.
create or replace function public.prune_stories()
returns trigger language plpgsql security definer set search_path = '' as $$
declare
  v_ids bigint[] := array(select distinct story_id from old_rows where story_id is not null);
begin
  if cardinality(v_ids) = 0 then return null; end if;
  delete from public.stories s
  where s.id = any (v_ids) and not exists (select 1 from public.mentions m where m.story_id = s.id);
  perform public.refresh_stories(v_ids);
  return null;
end;
$$;
revoke execute on function public.prune_stories() from public, anon, authenticated;
create trigger mentions_prune_stories after delete on public.mentions
  referencing old table as old_rows for each statement execute function public.prune_stories();

-- ======================================================================== AI triage
-- Stories waiting for Claude, newest first: company, up to 5 distinct headlines, the longest snippet,
-- the keywords they matched and how many outlets reported them.
create or replace function public.stories_to_triage(p_limit int default 100)
returns jsonb language sql stable security invoker set search_path = '' as $$
  select coalesce(jsonb_agg(t order by t.last_seen_at desc), '[]')
  from (
    select s.id, k.term as company, s.last_seen_at, s.source_count as sources,
      coalesce((select array_agg(h.title) from (
        select m.title from public.mentions m where m.story_id = s.id
        group by m.title order by min(m.ts) limit 5) h), '{}') as headlines,
      coalesce((select m.snippet from public.mentions m where m.story_id = s.id
        order by char_length(m.snippet) desc limit 1), '') as snippet,
      coalesce((select array_agg(distinct t.term) from public.mentions m, unnest(m.matched) as t(term)
        where m.story_id = s.id), '{}') as matched
    from public.stories s
    join public.keywords k on k.id = s.keyword_id
    where s.triage_status = 'pending' and s.last_seen_at > now() - interval '30 days'
    order by s.last_seen_at desc
    limit greatest(1, least(coalesce(p_limit, 100), 500))
  ) t;
$$;
revoke execute on function public.stories_to_triage(int) from public, anon, authenticated;
grant execute on function public.stories_to_triage(int) to service_role;

-- Save Claude's verdicts: p = [{"id", "relevant", "deal_type", "stage", "counterparty", "amount", "summary"}].
create or replace function public.save_triage(p jsonb, p_model text)
returns int language sql volatile security invoker set search_path = '' as $$
  with u as (
    update public.stories s set
      relevant = (r->>'relevant')::boolean,
      deal_type = left(coalesce(r->>'deal_type', ''), 40),
      stage = left(coalesce(r->>'stage', ''), 40),
      counterparty = left(coalesce(r->>'counterparty', ''), 200),
      amount = left(coalesce(r->>'amount', ''), 100),
      summary = left(coalesce(r->>'summary', ''), 600),
      triage_status = 'done', triage_error = '', triaged_at = now(), triage_model = left(coalesce(p_model, ''), 100)
    from jsonb_array_elements(coalesce(p, '[]')) r
    where s.id = (r->>'id')::bigint
    returning 1
  )
  select count(*)::int from u;
$$;
revoke execute on function public.save_triage(jsonb, text) from public, anon, authenticated;
grant execute on function public.save_triage(jsonb, text) to service_role;

-- A batch Claude couldn't sort: try again on a later run, and give up after 3 attempts.
create or replace function public.triage_failed(p_ids bigint[], p_error text)
returns void language sql volatile security invoker set search_path = '' as $$
  update public.stories set
    triage_attempts = triage_attempts + 1,
    triage_error = left(coalesce(p_error, ''), 300),
    triage_status = case when triage_attempts + 1 >= 3 then 'failed' else 'pending' end
  where id = any (p_ids) and triage_status = 'pending';
$$;
revoke execute on function public.triage_failed(bigint[], text) from public, anon, authenticated;
grant execute on function public.triage_failed(bigint[], text) to service_role;

-- ======================================================================== dashboard queries
-- Same filters as before, plus:
--   deals_only: hide stories Claude sorted as not about a deal (unsorted stories stay visible)
--   deal_type:  only stories of that kind
create or replace function public.filtered_mentions(f jsonb default '{}')
returns setof public.mentions language sql stable security invoker set search_path = '' as $$
  select m.*
  from public.mentions m
  where (nullif(f->>'keyword_id', '') is null or m.keyword_id = (f->>'keyword_id')::bigint)
    and (nullif(f->>'watchlist_id', '') is null or exists (
          select 1 from public.watchlist_companies wc
          where wc.keyword_id = m.keyword_id and wc.watchlist_id = (f->>'watchlist_id')::bigint))
    and (nullif(f->>'source', '') is null or m.source = f->>'source')
    and (nullif(f->>'sentiment', '') is null or m.sentiment_label = f->>'sentiment')
    and (not coalesce((f->>'starred')::boolean, false) or m.starred)
    and (not coalesce((f->>'unread')::boolean, false) or not m.is_read)
    and (nullif(f->>'days', '') is null or m.ts >= now() - make_interval(days => (f->>'days')::int))
    and (not coalesce((f->>'deals_only')::boolean, false) or not exists (
          select 1 from public.stories s where s.id = m.story_id and s.relevant = false))
    and (nullif(f->>'deal_type', '') is null or exists (
          select 1 from public.stories s where s.id = m.story_id and s.deal_type = f->>'deal_type'))
    and (
      coalesce(trim(f->>'q'), '') = ''
      or concat_ws(' ', m.title, m.snippet, m.author, m.source_name) ilike
         '%' || replace(replace(replace(trim(f->>'q'), '\', '\\'), '%', '\%'), '_', '\_') || '%'
    );
$$;

-- One row per story (its earliest matching mention; ungrouped mentions are their own story), for the
-- dashboard's grouped list. Embed stories(*) to get the story's outlet count and Claude's verdict.
create or replace function public.story_mentions(f jsonb default '{}')
returns setof public.mentions language sql stable security invoker set search_path = '' as $$
  select distinct on (coalesce(m.story_id, -m.id)) m.*
  from public.filtered_mentions(f) m
  order by coalesce(m.story_id, -m.id), m.ts asc, m.id asc;
$$;
revoke execute on function public.story_mentions(jsonb) from public, anon;
grant execute on function public.story_mentions(jsonb) to authenticated;

-- The dashboard figures, plus stories (distinct events), deals and stories set aside as not deals.
create or replace function public.mention_stats(f jsonb default '{}')
returns jsonb language sql stable security invoker set search_path = '' as $$
  with m as (select * from public.filtered_mentions(f)),
  st as (
    select distinct m.story_id from m where m.story_id is not null
  )
  select jsonb_build_object(
    'total',  (select count(*) from m),
    'unread', (select count(*) from m where not is_read),
    'stories', (select count(distinct coalesce(story_id, -id)) from m),
    'deals', (select count(*) from st join public.stories s on s.id = st.story_id where s.relevant),
    'not_deals', (select count(*) from st join public.stories s on s.id = st.story_id where s.relevant = false),
    'unsorted', (select count(*) from st join public.stories s on s.id = st.story_id where s.relevant is null),
    'by_deal_type', coalesce((
      select jsonb_agg(jsonb_build_object('deal_type', deal_type, 'n', n) order by n desc)
      from (select s.deal_type, count(*) as n from st join public.stories s on s.id = st.story_id
            where s.relevant and s.deal_type <> '' group by 1) d), '[]'),
    'daily', coalesce((
      select jsonb_agg(jsonb_build_object('day', day, 'n', n) order by day)
      from (select to_char(ts at time zone 'utc', 'YYYY-MM-DD') as day, count(*) as n from m group by 1) d), '[]'),
    'by_source', coalesce((
      select jsonb_agg(jsonb_build_object('source', source, 'n', n) order by n desc)
      from (select source, count(*) as n from m group by 1) d), '[]'),
    'by_keyword', coalesce((
      select jsonb_agg(jsonb_build_object('keyword', k.term, 'n', d.n) order by d.n desc)
      from (select keyword_id, count(*) as n from m group by 1) d join public.keywords k on k.id = d.keyword_id), '[]'),
    'by_sentiment', coalesce((
      select jsonb_agg(jsonb_build_object('label', sentiment_label, 'n', n))
      from (select sentiment_label, count(*) as n from m group by 1) d), '[]'),
    'top_outlets', coalesce((
      select jsonb_agg(jsonb_build_object('name', source_name, 'n', n) order by n desc)
      from (select source_name, count(*) as n from m where source_name <> '' group by 1 order by 2 desc limit 8) d), '[]')
  );
$$;
