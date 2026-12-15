-- Event & conference tracking.
-- Topic keywords now belong to a group: 'deal' (the Keywords tab) or 'event' (the Events tab). Runs collect
-- both alike (a story is kept when it names a company and contains any active keyword), so event terms
-- need no collector changes; the Events tab lists the mentions whose matched keywords include one.

-- "if not exists" so this can also be pasted into the Supabase SQL Editor and still apply cleanly afterwards.
alter table public.keywords
  add column if not exists topic_group text not null default 'deal' check (topic_group in ('deal', 'event'));

-- The Events tab filters mentions by matched keyword.
create index if not exists mentions_matched_idx on public.mentions using gin (matched);

-- Starter event terms. Plurals match too (conference → conferences). Exclusions drop the common
-- non-event uses. A term that already exists as a keyword is left alone.
insert into public.keywords (term, kind, topic_group, exclude) values
  ('conference',  'topic', 'event', 'conference call, press conference, news conference'),
  ('summit',      'topic', 'event', ''),
  ('keynote',     'topic', 'event', ''),
  ('speaking at', 'topic', 'event', ''),
  ('panelist',    'topic', 'event', ''),
  ('trade show',  'topic', 'event', ''),
  ('expo',        'topic', 'event', ''),
  ('webinar',     'topic', 'event', ''),
  ('award',       'topic', 'event', 'contract award, award-winning')
on conflict do nothing;
