-- Runs requested through Claude (the connector, or the @claude GitHub Action through the connector).
-- The requester's email must be in Settings' allowed email domain; the digest is then emailed to them.
--
-- Token kinds:
--   personal: a member's own token; the requester is the token's owner.
--   github:   created by an admin for the GitHub Action; the requester is the commenter, whose email the
--             workflow resolves and sends in the X-Forecaster-Requester header (Claude can't change it).

alter table public.api_tokens
  add column kind text not null default 'personal' check (kind in ('personal', 'github'));
grant select (kind) on public.api_tokens to authenticated;

alter table public.runs drop constraint if exists runs_trigger_check;
alter table public.runs add constraint runs_trigger_check check (trigger in ('manual', 'cron', 'claude'));
alter table public.runs add column requested_by text;

drop function if exists public.create_api_token(text);
create or replace function public.create_api_token(p_name text, p_kind text default 'personal')
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  v_token text;
  v_id bigint;
begin
  if not public.is_member() then
    raise exception 'Only members can create tokens' using errcode = '42501';
  end if;
  if p_kind not in ('personal', 'github') then
    raise exception 'Token kind must be personal or github';
  end if;
  if p_kind = 'github' and not public.is_admin() then
    raise exception 'Only admins can create a GitHub Action token' using errcode = '42501';
  end if;
  if (select count(*) from public.api_tokens where user_id = auth.uid() and revoked_at is null) >= 20 then
    raise exception 'You already have 20 active tokens. Revoke one first.';
  end if;
  v_token := 'fc_' || encode(extensions.gen_random_bytes(24), 'hex');
  insert into public.api_tokens (user_id, name, token_hash, prefix, kind)
  values (auth.uid(), trim(p_name), encode(extensions.digest(v_token, 'sha256'), 'hex'), left(v_token, 10), p_kind)
  returning id into v_id;
  return jsonb_build_object('id', v_id, 'name', trim(p_name), 'token', v_token, 'prefix', left(v_token, 10), 'kind', p_kind);
end;
$$;
revoke execute on function public.create_api_token(text, text) from public, anon;
grant execute on function public.create_api_token(text, text) to authenticated;

-- Adds the token kind. A GitHub token stops working when its creator is no longer an admin.
create or replace function public.api_token_user(p_token text)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  v_row public.api_tokens;
  v_member public.members;
begin
  select * into v_row from public.api_tokens
  where token_hash = encode(extensions.digest(coalesce(p_token, ''), 'sha256'), 'hex') and revoked_at is null;
  if not found then return null; end if;
  select * into v_member from public.members where user_id = v_row.user_id;
  if not found then return null; end if;
  if v_row.kind = 'github' and v_member.role <> 'admin' then return null; end if;
  update public.api_tokens set last_used_at = now()
  where id = v_row.id and (last_used_at is null or last_used_at < now() - interval '1 minute');
  return jsonb_build_object('user_id', v_row.user_id, 'email', v_member.email, 'token_id', v_row.id, 'kind', v_row.kind);
end;
$$;
revoke execute on function public.api_token_user(text) from public, anon, authenticated;
grant execute on function public.api_token_user(text) to service_role;
