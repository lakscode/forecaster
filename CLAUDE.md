# REstack Forecaster

Watches news, social channels and websites for stories that name a **watchlist company** together with one of
the **keywords** (acquisition, merger, funding round…), stores them in Supabase, shows them on a static
dashboard, and emails per-watchlist digests through Microsoft 365. Brand: **REstack** (exactly this casing),
product name **REstack Forecaster**, font **Roboto Slab**.

## Layout

- `supabase/migrations/` — schema, RLS, RPCs, cron. **Append-only**: never edit a migration that may be
  applied; add a new `YYYYMMDDHHMMSS_name.sql`. Check `npx supabase migration list --linked` when unsure.
- `supabase/functions/_shared/` — dependency-free TypeScript shared by the functions (runs in Deno and in
  Node for tests): `collectors.ts` (channels), `runner.ts` (a run), `text.ts`, `feed.ts`, `schedule.ts`,
  `email.ts` (digest + Microsoft Graph), `log.ts`, `auth.ts`, `mcp.ts` (Claude connector protocol + tools),
  `stories.ts` (grouping the same news into stories), `triage.ts` (Claude sorts stories, learning from members'
  corrections; the SDK call is injected), `brief.ts` (the per-watchlist brief Claude writes, and its email).
- `supabase/functions/collect/` — Edge Function: runs, cron, email actions. Deployed `--no-verify-jwt`
  (checks the user JWT or the cron secret itself).
- `supabase/functions/mcp/` — Edge Function: MCP connector for Claude (bearer API tokens, read-only tools).
- `web/` — static dashboard (vanilla ES module + supabase-js from a CDN), hosted on Vercel from `master`.
- `tests/` — `node --test` suites (Node ≥ 23.6 runs `.ts` natively; CI uses Node 24).
- `legacy/python/` — the original FastAPI app. Not deployed; don't change it.

## Commands

- `npm test` — all tests. Run before every commit; add tests for new shared logic.
- `node --check web/app.js` — syntax check for the dashboard (there is no bundler).
- `npm run serve` — dashboard on http://localhost:3000 (signed-in flows need a real account).
- `npm run db:push` / `npm run functions:deploy` — deploy (Supabase CLI, project linked locally).

## Rules

- **Never commit secrets.** `supabase/functions/.env` and `.env` are git-ignored. `web/config.js` holds only the
  *publishable* key (`sb_publishable_…`); a secret key (`sb_secret_…`) must never go in `web/`.
- **Don't deploy or push to `master` unless asked.** Pushing to `master` redeploys the Vercel site. Database
  pushes and function deploys change the live project; ask first and say what will change.
- Every dashboard action goes through `guard(fn, "verb the thing")` (error banner + busy indicator); contexts
  starting with "refresh" are background refreshes and stay quiet.
- `web/app.js` has a browser copy of `nextRunAt` from `_shared/schedule.ts`; keep the two in step.
  Same for `DEAL_LABELS` from `_shared/triage.ts` (also the deal-type options in `web/index.html` and `mcp.ts`).
  Same for `parseAliases` from `_shared/text.ts`.
- When editing code with scripts, don't use JavaScript `String.replace` with replacement strings containing
  `$` (it collapses `$$`); use an editor or Python `str.replace`.
- Database functions are `security definer set search_path = ''` when they need elevated access, with
  `revoke … from public, anon` and explicit grants. Members are checked with `public.is_member()` /
  `public.is_admin()`.
- User-visible text: plain, specific, no jargon; errors say what happened and what to do.
