-- Thumbs up / thumbs down on each mention, shared by the team like the star.
-- 1 = thumbs up, -1 = thumbs down, null = not rated.
alter table public.mentions add column rating smallint check (rating in (-1, 1));

-- Members may set the rating alongside the other triage flags (collected content stays read-only).
grant update (rating) on public.mentions to authenticated;
