-- Weekly brief per watchlist: Claude writes a short report of the list's deal activity over the period
-- (overview, key deals, themes, what to watch) and it is emailed to the brief's own recipients on the days
-- and at the time chosen, in the list's brief time zone. Separate from the per-run digest (email_to).
-- The scheduler (cron every 5 minutes) sends a brief when its slot has passed and it hasn't been tried since.
--   brief_weekdays:   1 = Monday … 7 = Sunday
--   brief_last_try_at: when the scheduler last tried (stops a failing send from retrying every tick)
--   brief_last_sent_at: when a brief last went out (scheduled or "Send brief now"); the next brief covers from here
--   brief_status:     outcome of the last attempt, shown in the dashboard

alter table public.watchlists
  add column brief_enabled      boolean not null default false,
  add column brief_weekdays     int[]   not null default '{1}'
    check (cardinality(brief_weekdays) between 1 and 7 and brief_weekdays <@ array[1, 2, 3, 4, 5, 6, 7]),
  add column brief_time         text    not null default '08:00' check (brief_time ~ '^([01][0-9]|2[0-3]):[0-5][0-9]$'),
  add column brief_timezone     text    not null default 'UTC' check (char_length(brief_timezone) between 1 and 64),
  add column brief_to           text[]  not null default '{}'
    check (cardinality(brief_to) <= 50
           and (cardinality(brief_to) = 0
                or array_to_string(brief_to, ',') ~* '^[^@,\s]+@[^@,\s]+\.[a-z]{2,}(,[^@,\s]+@[^@,\s]+\.[a-z]{2,})*$')),
  add column brief_last_try_at  timestamptz,
  add column brief_last_sent_at timestamptz,
  add column brief_status       text    not null default '';

-- A brief can't be switched on without recipients.
alter table public.watchlists add constraint watchlists_brief_recipients
  check (not brief_enabled or cardinality(brief_to) > 0);

-- The audit trail records setting changes, not the scheduler's bookkeeping.
drop trigger audit_watchlists on public.watchlists;
create trigger audit_watchlists after insert or update or delete on public.watchlists
  for each row execute function public.audit_settings_change('Watchlist', 'name',
    'last_email_at,created_at,brief_last_try_at,brief_last_sent_at,brief_status', '');
