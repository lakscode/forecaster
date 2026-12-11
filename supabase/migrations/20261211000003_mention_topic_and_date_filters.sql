-- Dashboard filters for one keyword (topic) and a date range.
--   f.topic: keep mentions whose matched keywords include this term (case-insensitive), e.g. 'private equity'.
--   f.from / f.to: keep mentions with from <= ts < to (timestamps; the dashboard sends local midnights).
-- Same signature as before, so story_mentions(), mention_stats() and mark_mentions_read() pick these up.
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
    and (nullif(f->>'from', '') is null or m.ts >= (f->>'from')::timestamptz)
    and (nullif(f->>'to', '') is null or m.ts < (f->>'to')::timestamptz)
    and (nullif(f->>'topic', '') is null or exists (
          select 1 from unnest(m.matched) t where lower(t) = lower(f->>'topic')))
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
