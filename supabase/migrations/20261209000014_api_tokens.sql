-- Personal API tokens for the Claude connector (Edge Function "mcp"). A member creates a token in
-- Settings > Connect Claude; it's shown once. Only its SHA-256 hash is stored. A token acts as its owner
-- and stops working when it's revoked or the owner is no longer a member.

create extension if not exists pgcrypto with schema extensions;

create table public.api_tokens (
  id           bigint generated always as identity primary key,
  user_id      uuid not null references auth.users (id) on delete cascade,
  name         text not null check (char_length(trim(name)) between 1 and 80),
  token_hash   text not null unique,
  prefix       text not null,
  created_at   timestamptz not null default now(),
  last_used_at timestamptz,
  revoked_at   timestamptz
);
create index api_tokens_user_idx on public.api_tokens (user_id);

alter table public.api_tokens enable row level security;
create policy "members read own tokens" on public.api_tokens for select to authenticated
  using (user_id = (select auth.uid()) and (select public.is_member()));
revoke all on public.api_tokens from anon, authenticated;
grant select (id, name, prefix, created_at, last_used_at, revoked_at, user_id) on public.api_tokens to authenticated;

-- Create a token for the signed-in member. Returns the token once; it can't be read again.
create or replace function public.create_api_token(p_name text)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  v_token text;
  v_id bigint;
begin
  if not public.is_member() then
    raise exception 'Only members can create tokens' using errcode = '42501';
  end if;
  if (select count(*) from public.api_tokens where user_id = auth.uid() and revoked_at is null) >= 20 then
    raise exception 'You already have 20 active tokens. Revoke one first.';
  end if;
  v_token := 'fc_' || encode(extensions.gen_random_bytes(24), 'hex');
  insert into public.api_tokens (user_id, name, token_hash, prefix)
  values (auth.uid(), trim(p_name), encode(extensions.digest(v_token, 'sha256'), 'hex'), left(v_token, 10))
  returning id into v_id;
  return jsonb_build_object('id', v_id, 'name', trim(p_name), 'token', v_token, 'prefix', left(v_token, 10));
end;
$$;

-- Revoke one of your tokens (admins can revoke anyone's).
create or replace function public.revoke_api_token(p_id bigint)
returns void language plpgsql security definer set search_path = '' as $$
begin
  update public.api_tokens set revoked_at = now()
  where id = p_id and revoked_at is null and (user_id = auth.uid() or public.is_admin());
  if not found then raise exception 'Token not found'; end if;
end;
$$;

-- For the mcp function: who does this token belong to? Null when unknown, revoked, or not a member.
create or replace function public.api_token_user(p_token text)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  v_row public.api_tokens;
  v_email text;
begin
  select * into v_row from public.api_tokens
  where token_hash = encode(extensions.digest(coalesce(p_token, ''), 'sha256'), 'hex') and revoked_at is null;
  if not found then return null; end if;
  select email into v_email from public.members where user_id = v_row.user_id;
  if v_email is null then return null; end if;
  update public.api_tokens set last_used_at = now()
  where id = v_row.id and (last_used_at is null or last_used_at < now() - interval '1 minute');
  return jsonb_build_object('user_id', v_row.user_id, 'email', v_email, 'token_id', v_row.id);
end;
$$;

revoke execute on function public.create_api_token(text), public.revoke_api_token(bigint) from public, anon;
grant execute on function public.create_api_token(text), public.revoke_api_token(bigint) to authenticated;
revoke execute on function public.api_token_user(text) from public, anon, authenticated;
grant execute on function public.api_token_user(text) to service_role;
