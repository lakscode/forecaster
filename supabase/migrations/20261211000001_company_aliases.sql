-- Company aliases: other names a company goes by ("BREIT", "Blackstone Real Estate"). Runs search for any of
-- a company's names (on channels whose search supports OR) and match any of them; the ticker (keywords.ticker)
-- also matches when written as $BX, NYSE: BX or (BX). Grouping and Claude's sorting know every name.

alter table public.keywords
  add column aliases text[] not null default '{}'
  check (cardinality(aliases) <= 10 and char_length(array_to_string(aliases, '')) <= 1000);

-- Same keywords as before, now with each company's aliases and ticker (return type changes: drop first).
drop function if exists public.collection_keywords(bigint, bigint);
create function public.collection_keywords(p_keyword_id bigint default null, p_watchlist_id bigint default null)
returns table (id bigint, term text, exclude text, aliases text[], ticker text)
language sql stable security invoker set search_path = '' as $$
  select k.id, k.term, k.exclude, k.aliases, k.ticker
  from public.keywords k
  where k.enabled
    and (p_keyword_id is null or k.id = p_keyword_id)
    and case
      when p_watchlist_id is not null then exists (
        select 1 from public.watchlist_companies wc where wc.keyword_id = k.id and wc.watchlist_id = p_watchlist_id)
      when p_keyword_id is not null then true
      when k.kind = 'topic' then true
      else exists (
        select 1 from public.watchlist_companies wc join public.watchlists w on w.id = wc.watchlist_id
        where wc.keyword_id = k.id and w.enabled)
    end
  order by k.id;
$$;
revoke execute on function public.collection_keywords(bigint, bigint) from public, anon;
grant execute on function public.collection_keywords(bigint, bigint) to authenticated, service_role;

-- Stories waiting for Claude, as before, plus the company's aliases and ticker.
create or replace function public.stories_to_triage(p_limit int default 100)
returns jsonb language sql stable security invoker set search_path = '' as $$
  select coalesce(jsonb_agg(t order by t.last_seen_at desc), '[]')
  from (
    select s.id, k.term as company, k.aliases, k.ticker, s.last_seen_at, s.source_count as sources,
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
