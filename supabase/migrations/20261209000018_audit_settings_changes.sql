-- Audit trail: every change to settings and configuration goes to the Logs tab (source 'settings') with who
-- made it and the before/after values. Done with triggers, so changes are recorded however they are made
-- (dashboard, SQL editor, functions). Collected data (mentions, runs) is not audited.
-- "Clear collected data > also clear run history and logs" now keeps these entries.

create or replace function public.audit_settings_change()
returns trigger language plpgsql security definer set search_path = '' as $$
declare
  -- Trigger arguments: label, name column, ignored columns (csv), hidden columns (csv).
  v_label  text := tg_argv[0];
  v_namecol text := tg_argv[1];
  v_ignore text[] := string_to_array(coalesce(nullif(tg_argv[2], ''), '-'), ',');
  v_hidden text[] := string_to_array(coalesce(nullif(tg_argv[3], ''), '-'), ',');
  v_old jsonb := case when tg_op <> 'INSERT' then to_jsonb(old) end;
  v_new jsonb := case when tg_op <> 'DELETE' then to_jsonb(new) end;
  v_row jsonb := coalesce(v_new, v_old);
  v_name text;
  v_changes jsonb;
  v_summary text;
  v_uid uuid := auth.uid();
  v_who text;
  v_term text;
  v_list text;
  v_msg text;
begin
  -- Who: the signed-in member, else the server (Edge Functions use the service role), else the database
  -- (SQL editor, migrations, sign-up triggers).
  select email into v_who from public.members where user_id = v_uid;
  v_who := coalesce(v_who,
    case when v_uid is not null then 'user ' || v_uid::text
         when coalesce(auth.role(), '') = 'service_role' then 'the server'
         else 'the database' end);

  if tg_table_name = 'watchlist_companies' then
    select term into v_term from public.keywords where id = (v_row->>'keyword_id')::bigint;
    select name into v_list from public.watchlists where id = (v_row->>'watchlist_id')::bigint;
    -- Rows removed because their list or company was deleted: that deletion is already logged.
    if v_term is null or v_list is null then return null; end if;
    v_name := format('%s on %s', v_term, v_list);
    v_msg := case when tg_op = 'INSERT'
      then format('Company "%s" added to watchlist "%s" by %s', v_term, v_list, v_who)
      else format('Company "%s" removed from watchlist "%s" by %s', v_term, v_list, v_who) end;
  else
    v_name := coalesce(v_row->>v_namecol, '');
  end if;

  if tg_op = 'UPDATE' then
    select jsonb_object_agg(k, jsonb_build_object(
             'from', case when k = any(v_hidden) then to_jsonb('(hidden)'::text) else v_old->k end,
             'to',   case when k = any(v_hidden) then to_jsonb('(hidden)'::text) else v_new->k end)),
           string_agg(format('%s: %s → %s', k,
             case when k = any(v_hidden) then '(hidden)' else left(coalesce(v_old->>k, 'empty'), 60) end,
             case when k = any(v_hidden) then '(hidden)' else left(coalesce(v_new->>k, 'empty'), 60) end), '; ' order by k)
      into v_changes, v_summary
    from jsonb_object_keys(v_new) k
    where k <> all(v_ignore) and (v_old->k) is distinct from (v_new->k);
    if v_changes is null then return null; end if; -- only bookkeeping columns changed
  end if;

  insert into public.logs (level, source, message, details) values (
    case when tg_op = 'DELETE' then 'warn' else 'info' end,
    'settings',
    left(coalesce(v_msg, case tg_op
      when 'INSERT' then format('%s%s added by %s', v_label, case when v_name <> '' then format(' "%s"', v_name) else '' end, v_who)
      when 'DELETE' then format('%s%s deleted by %s', v_label, case when v_name <> '' then format(' "%s"', v_name) else '' end, v_who)
      else format('%s%s changed by %s: %s', v_label, case when v_name <> '' then format(' "%s"', v_name) else '' end, v_who, v_summary)
    end), 1000),
    jsonb_build_object('table', tg_table_name, 'action', lower(tg_op), 'by', v_who, 'by_user_id', v_uid, 'item', v_name)
      || case when v_changes is not null then jsonb_build_object('changes', v_changes) else '{}' end
      || case when tg_op = 'INSERT' then jsonb_build_object('values', v_new - v_ignore - v_hidden) else '{}' end
      || case when tg_op = 'DELETE' then jsonb_build_object('values', v_old - v_ignore - v_hidden) else '{}' end
  );
  return null;
end;
$$;
revoke all on function public.audit_settings_change() from public, anon, authenticated;

-- label, name column, ignored columns, hidden columns
create trigger audit_app_settings after update on public.app_settings
  for each row execute function public.audit_settings_change('Settings', '', 'updated_at,last_cron_at', 'webhook_url');
create trigger audit_watchlists after insert or update or delete on public.watchlists
  for each row execute function public.audit_settings_change('Watchlist', 'name', 'last_email_at,created_at', '');
create trigger audit_watchlist_companies after insert or delete on public.watchlist_companies
  for each row execute function public.audit_settings_change('Watchlist company', '', 'added_at', '');
create trigger audit_keywords after insert or update or delete on public.keywords
  for each row execute function public.audit_settings_change('Keyword or company', 'term', 'created_at,created_by', '');
create trigger audit_sources after update on public.sources
  for each row execute function public.audit_settings_change('Channel', 'key', '', '');
create trigger audit_feeds after insert or update or delete on public.feeds
  for each row execute function public.audit_settings_change('Site', 'name', 'created_at', '');
create trigger audit_members after insert or update or delete on public.members
  for each row execute function public.audit_settings_change('Team member', 'email', 'created_at', '');
create trigger audit_api_tokens after insert or update or delete on public.api_tokens
  for each row execute function public.audit_settings_change('Claude token', 'name', 'last_used_at,created_at', 'token_hash');

-- Same as 20261209000007, except that clearing history keeps the settings audit trail.
create or replace function public.clear_collected_data(p_keep_starred boolean default true, p_clear_history boolean default false)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  v_mentions int;
  v_runs int := 0;
  v_logs int := 0;
  v_email text;
  v_started timestamptz;
begin
  if not public.is_admin() then
    raise exception 'Only admins can clear collected data' using errcode = '42501';
  end if;

  with stuck as (
    update public.runs set status = 'interrupted', finished_at = now()
    where status = 'running' and started_at < now() - interval '15 minutes'
    returning id
  )
  insert into public.logs (level, source, message, details)
  select 'warn', 'run', 'Run marked interrupted: it never finished (time limit reached?)', jsonb_build_object('interrupted_run', id)
  from stuck;

  select started_at into v_started from public.runs where status = 'running' order by started_at limit 1;
  if v_started is not null then
    raise exception 'A collection run is in progress (started %). Wait for it to finish, then try again.',
      to_char(v_started at time zone 'utc', 'HH24:MI "UTC"')
      using hint = 'run_in_progress';
  end if;

  delete from public.mentions where not (p_keep_starred and starred);
  get diagnostics v_mentions = row_count;

  if p_clear_history then
    delete from public.logs where source <> 'settings';
    get diagnostics v_logs = row_count;
    delete from public.runs where id is not null;
    get diagnostics v_runs = row_count;
  end if;

  select email into v_email from public.members where user_id = auth.uid();
  insert into public.logs (level, source, message, details) values (
    'warn', 'settings', format('Collected data cleared by %s', coalesce(v_email, 'an admin')),
    jsonb_build_object('mentions_deleted', v_mentions, 'runs_deleted', v_runs, 'logs_deleted', v_logs,
                       'kept_starred', p_keep_starred, 'cleared_history', p_clear_history, 'by', v_email));

  return jsonb_build_object('mentions', v_mentions, 'runs', v_runs, 'logs', v_logs);
end;
$$;
revoke execute on function public.clear_collected_data(boolean, boolean) from public, anon;
grant execute on function public.clear_collected_data(boolean, boolean) to authenticated;
