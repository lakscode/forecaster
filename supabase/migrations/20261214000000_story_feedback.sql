-- Story corrections: a member can say Claude got a story wrong ("Not a deal", "It's a deal", another deal
-- type), with an optional reason. The correction replaces the verdict everywhere (dashboard, filters, activity,
-- digests, connector), Claude never overwrites it, and recent corrections are shown to Claude as examples when
-- it sorts new stories, so the same mistake becomes less likely.
--
--   reviewed_at / reviewed_by / reviewed_by_user: who corrected the story and when (null / '' when not corrected)
--   review_note: the reason they gave (optional)
--   ai_verdict:  Claude's verdict before the first correction ({relevant, deal_type, stage, counterparty, amount,
--                summary, model}); null when the story was corrected before Claude sorted it. Used to undo.

alter table public.stories
  add column reviewed_at      timestamptz,
  add column reviewed_by      text not null default '',
  add column reviewed_by_user uuid references auth.users (id) on delete set null,
  add column review_note      text not null default '',
  add column ai_verdict       jsonb;
create index stories_reviewed_idx on public.stories (reviewed_at desc) where reviewed_at is not null;

-- ======================================================================== correct a story
-- p_relevant: true = it is about a deal, false = it is not.
-- p_deal_type: the kind of deal when p_relevant (empty: keep Claude's kind if it said deal, else 'other').
-- Returns the story row.
create or replace function public.review_story(p_id bigint, p_relevant boolean, p_deal_type text default '', p_note text default '')
returns jsonb language plpgsql volatile security definer set search_path = '' as $$
declare
  s public.stories;
  v_ai jsonb;
  v_ai_deal boolean;
  v_type text := coalesce(trim(p_deal_type), '');
  v_who text;
  v_company text;
begin
  if not public.is_member() then
    raise exception 'Only team members can correct stories' using errcode = '42501';
  end if;
  if p_relevant is null then
    raise exception 'Say whether the story is about a deal' using errcode = '22023';
  end if;
  if v_type <> '' and v_type not in ('acquisition', 'merger', 'funding', 'divestiture', 'ipo', 'joint_venture',
      'debt_financing', 'property_deal', 'other') then
    raise exception 'Unknown deal type "%"', v_type using errcode = '22023';
  end if;

  select * into s from public.stories where id = p_id for update;
  if not found then
    raise exception 'This story no longer exists (its mentions may have been deleted). Refresh the page.' using errcode = 'P0002';
  end if;

  -- Keep Claude's own verdict from before the first correction.
  v_ai := case when s.reviewed_at is not null then s.ai_verdict
               when s.triage_status = 'done' then jsonb_build_object(
                 'relevant', s.relevant, 'deal_type', s.deal_type, 'stage', s.stage, 'counterparty', s.counterparty,
                 'amount', s.amount, 'summary', s.summary, 'model', s.triage_model) end;
  v_ai_deal := coalesce((v_ai->>'relevant')::boolean, false);
  select email into v_who from public.members where user_id = auth.uid();
  select term into v_company from public.keywords where id = s.keyword_id;

  update public.stories set
    relevant = p_relevant,
    deal_type = case when not p_relevant then 'none'
                     when v_type <> '' then v_type
                     when v_ai_deal then v_ai->>'deal_type'
                     else 'other' end,
    -- Claude's details describe a deal only when it said deal; its summary of a non-deal says why it isn't one.
    stage = case when p_relevant and v_ai_deal then v_ai->>'stage' else 'unknown' end,
    counterparty = case when p_relevant and v_ai_deal then v_ai->>'counterparty' else '' end,
    amount = case when p_relevant and v_ai_deal then v_ai->>'amount' else '' end,
    summary = case when p_relevant and not v_ai_deal then '' else coalesce(v_ai->>'summary', '') end,
    triage_status = 'done', triage_error = '',
    ai_verdict = v_ai,
    reviewed_at = now(), reviewed_by = coalesce(v_who, ''), reviewed_by_user = auth.uid(),
    review_note = left(coalesce(trim(p_note), ''), 500)
  where id = p_id
  returning * into s;

  insert into public.logs (level, source, message, details) values ('info', 'review',
    left(format('Story about %s marked %s by %s: "%s"%s', coalesce(v_company, 'a company'),
      case when p_relevant then 'as a deal (' || s.deal_type || ')' else 'as not a deal' end,
      coalesce(v_who, 'a member'), left(s.headline, 120),
      case when s.review_note <> '' then format(' (reason: %s)', left(s.review_note, 200)) else '' end), 1000),
    jsonb_build_object('story_id', s.id, 'company', v_company, 'relevant', p_relevant, 'deal_type', s.deal_type,
      'note', s.review_note, 'by', v_who, 'by_user_id', auth.uid(), 'claude', v_ai));
  return to_jsonb(s);
end;
$$;
revoke execute on function public.review_story(bigint, boolean, text, text) from public, anon;
grant execute on function public.review_story(bigint, boolean, text, text) to authenticated;

-- Undo a correction: back to Claude's verdict, or back to "not sorted yet" (Claude sorts it on the next run)
-- when the story was corrected before Claude saw it.
create or replace function public.undo_story_review(p_id bigint)
returns jsonb language plpgsql volatile security definer set search_path = '' as $$
declare
  s public.stories;
  v_who text;
begin
  if not public.is_member() then
    raise exception 'Only team members can correct stories' using errcode = '42501';
  end if;
  select * into s from public.stories where id = p_id for update;
  if not found then
    raise exception 'This story no longer exists (its mentions may have been deleted). Refresh the page.' using errcode = 'P0002';
  end if;
  if s.reviewed_at is null then return to_jsonb(s); end if;

  if s.ai_verdict is not null then
    update public.stories set
      relevant = (s.ai_verdict->>'relevant')::boolean,
      deal_type = coalesce(s.ai_verdict->>'deal_type', ''), stage = coalesce(s.ai_verdict->>'stage', ''),
      counterparty = coalesce(s.ai_verdict->>'counterparty', ''), amount = coalesce(s.ai_verdict->>'amount', ''),
      summary = coalesce(s.ai_verdict->>'summary', ''),
      reviewed_at = null, reviewed_by = '', reviewed_by_user = null, review_note = '', ai_verdict = null
    where id = p_id returning * into s;
  else
    update public.stories set
      relevant = null, deal_type = '', stage = '', counterparty = '', amount = '', summary = '',
      triage_status = 'pending', triage_attempts = 0, triage_error = '',
      reviewed_at = null, reviewed_by = '', reviewed_by_user = null, review_note = '', ai_verdict = null
    where id = p_id returning * into s;
  end if;

  select email into v_who from public.members where user_id = auth.uid();
  insert into public.logs (level, source, message, details) values ('info', 'review',
    left(format('Correction undone by %s: "%s"', coalesce(v_who, 'a member'), left(s.headline, 120)), 1000),
    jsonb_build_object('story_id', s.id, 'by', v_who, 'by_user_id', auth.uid()));
  return to_jsonb(s);
end;
$$;
revoke execute on function public.undo_story_review(bigint) from public, anon;
grant execute on function public.undo_story_review(bigint) to authenticated;

-- ======================================================================== Claude never overwrites a person
-- Same as before, except corrected stories are left alone (a correction can land while a batch is with Claude).
create or replace function public.save_triage(p jsonb, p_model text)
returns int language sql volatile security invoker set search_path = '' as $$
  with u as (
    update public.stories s set
      relevant = (r->>'relevant')::boolean,
      deal_type = left(coalesce(r->>'deal_type', ''), 40),
      stage = left(coalesce(r->>'stage', ''), 40),
      counterparty = left(coalesce(r->>'counterparty', ''), 200),
      amount = left(coalesce(r->>'amount', ''), 100),
      summary = left(coalesce(r->>'summary', ''), 600),
      triage_status = 'done', triage_error = '', triaged_at = now(), triage_model = left(coalesce(p_model, ''), 100)
    from jsonb_array_elements(coalesce(p, '[]')) r
    where s.id = (r->>'id')::bigint and s.reviewed_at is null
    returning 1
  )
  select count(*)::int from u;
$$;
revoke execute on function public.save_triage(jsonb, text) from public, anon, authenticated;
grant execute on function public.save_triage(jsonb, text) to service_role;

-- ======================================================================== corrections as examples for Claude
-- Recent corrections that changed something (Claude said otherwise, or had not sorted the story), newest
-- first, from the last 180 days: company, up to 2 headlines, the corrected verdict, the reason and what
-- Claude had said.
create or replace function public.triage_examples(p_limit int default 40)
returns jsonb language sql stable security invoker set search_path = '' as $$
  select coalesce(jsonb_agg(t order by t.reviewed_at desc), '[]')
  from (
    select s.reviewed_at, k.term as company,
      coalesce((select array_agg(h.title) from (
        select m.title from public.mentions m where m.story_id = s.id
        group by m.title order by min(m.ts) limit 2) h), array[s.headline]) as headlines,
      s.relevant, s.deal_type, s.review_note as note,
      case when s.ai_verdict is null then null
           else jsonb_build_object('relevant', s.ai_verdict->'relevant', 'deal_type', s.ai_verdict->'deal_type') end as claude
    from public.stories s
    join public.keywords k on k.id = s.keyword_id
    where s.reviewed_at > now() - interval '180 days'
      and (s.ai_verdict is null
           or (s.ai_verdict->>'relevant')::boolean is distinct from s.relevant
           or (s.relevant and s.ai_verdict->>'deal_type' is distinct from s.deal_type))
    order by s.reviewed_at desc
    limit greatest(1, least(coalesce(p_limit, 40), 200))
  ) t;
$$;
revoke execute on function public.triage_examples(int) from public, anon, authenticated;
grant execute on function public.triage_examples(int) to service_role;
