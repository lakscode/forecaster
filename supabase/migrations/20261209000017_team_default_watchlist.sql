-- Team default watchlist: the list Claude uses when a prompt doesn't name one and the person asking has no
-- default of their own (members.default_watchlist, migration 0015). Null means all companies.
-- Admins set it in Settings > Connect Claude (app_settings is admin-updatable under the existing policy).

alter table public.app_settings
  add column default_watchlist_id bigint references public.watchlists (id) on delete set null;
