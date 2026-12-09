-- Personal default watchlist: the list the dashboard and the Watchlist tab open on after sign-in.
-- 'all' means every watchlist; a number is a watchlist id; null means no default (the last list used opens).
-- Members can't update public.members directly (roles live there), so the choice goes through an RPC.

alter table public.members
  add column default_watchlist text check (default_watchlist is null or default_watchlist ~ '^(all|[0-9]+)$');

create or replace function public.set_default_watchlist(p_watchlist text)
returns void language plpgsql security definer set search_path = '' as $$
begin
  if not public.is_member() then
    raise exception 'Only team members can choose a default watchlist' using errcode = '42501';
  end if;
  if p_watchlist is not null and p_watchlist <> 'all' then
    if p_watchlist !~ '^[0-9]+$'
       or not exists (select 1 from public.watchlists where id = p_watchlist::bigint) then
      raise exception 'That watchlist no longer exists. Reload the page and choose another.' using errcode = 'P0002';
    end if;
  end if;
  update public.members set default_watchlist = p_watchlist where user_id = auth.uid();
end;
$$;

revoke all on function public.set_default_watchlist(text) from public, anon;
grant execute on function public.set_default_watchlist(text) to authenticated;

-- A deleted list stops being anyone's default.
create or replace function public.clear_deleted_default_watchlist()
returns trigger language plpgsql security definer set search_path = '' as $$
begin
  update public.members set default_watchlist = null where default_watchlist = old.id::text;
  return old;
end;
$$;
revoke all on function public.clear_deleted_default_watchlist() from public, anon, authenticated;

create trigger watchlists_clear_default
  after delete on public.watchlists
  for each row execute function public.clear_deleted_default_watchlist();
