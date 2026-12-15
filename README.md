# REstack Forecaster (Supabase)

REstack Forecaster watches social channels, news outlets and websites for the keywords your team sets up. It stores every mention, removes duplicates, scores sentiment and shows everything on a shared dashboard. It runs entirely on Supabase, so there is no server for you to host.

| Piece | Supabase feature |
|---|---|
| Keywords, feeds, mentions, runs, settings | Postgres, with row-level security on every table |
| Sign-in and team access | Supabase Auth: email/password or a magic link, plus a `members` table |
| Collection from 11 channels | Edge Function `collect` (TypeScript) |
| Scheduled runs | `pg_cron` + `pg_net` call the function every 5 minutes; the function decides whether a run is due |
| Live run status | Realtime on the `runs` table |
| Dashboard | A static page in `web/` that uses supabase-js |

## Deploy

You need the [Supabase CLI](https://supabase.com/docs/guides/cli) and a hosted Supabase project. In Project Settings > API Keys, create a publishable key and a secret key if the project doesn't have them yet. See [API keys](#api-keys) below.

```bash
# 1. Link this folder to your project and create the database
supabase login
supabase link --project-ref <your-project-ref>
supabase db push

# 2. Set the function secrets (all optional: API keys for the channels that need them)
cp supabase/functions/.env.example supabase/functions/.env   # then edit it
supabase secrets set --env-file supabase/functions/.env

# 3. Deploy the collector and the Claude connector
supabase functions deploy collect --no-verify-jwt
supabase functions deploy mcp --no-verify-jwt
```

The same steps are available as npm scripts: `npm run link`, `npm run db:push`, `npm run secrets:set`, `npm run functions:deploy` (or `npm run deploy` for the database and both functions together).

**Automatic deployment from GitHub.** `.github/workflows/deploy.yml` runs the tests on every push to `master` that changes `supabase/`. If they pass, it applies new migrations with `supabase db push` and then redeploys both functions. You can also run it by hand from the repository's Actions tab (**Deploy Supabase > Run workflow**). Vercel deploys the dashboard from `master` separately.

The workflow needs these repository secrets (Settings > Secrets and variables > Actions):

| Secret | Value |
|---|---|
| `SUPABASE_ACCESS_TOKEN` | A personal access token of a project owner or admin, from supabase.com/dashboard/account/tokens |
| `SUPABASE_DB_PASSWORD` | The project's database password |
| `SUPABASE_PROJECT_ID` | The project ref (the ID in the project's URL) |
| `ANTHROPIC_API_KEY` (optional) | Copied to the functions' secrets so Claude sorts stories |

Other function secrets, such as channel API keys and Microsoft 365, are still set once with `npm run secrets:set`.

4. **Turn on the schedule.** After you sign in as admin, go to Settings > Schedule and click **Turn on the scheduler**. Choose *Every few minutes* or *Daily at set times* in your time zone. The scheduler's shared secret is generated inside the database, so you no longer need to set `CRON_SECRET` or run `supabase/setup/vault.sql`.
5. **Configure Auth.** In the Dashboard, go to Authentication > URL Configuration. Set the Site URL to wherever the dashboard will be hosted (for local use, `http://127.0.0.1:3000`). Leave **Confirm email** on, because the email-domain auto-approval below depends on it.
6. **Configure the dashboard.** Copy `web/config.example.js` to `web/config.js` and fill in the project URL and the **publishable** key (`sb_publishable_…`) from Project Settings > API Keys. The dashboard refuses to start if it finds a secret key there.
7. **Run the dashboard.** Use `npm run serve` (which runs `python -m http.server 3000 --directory web`) and open http://127.0.0.1:3000. You can also host the `web/` folder on any static host, such as Netlify, Vercel, Azure Static Web Apps or GitHub Pages.
8. **Sign up right away.** The first account created becomes the **admin**.

## Hosting the dashboard on Vercel

The dashboard is a static site, so it needs no server functions. `vercel.json` serves the `web/` folder as-is, and `.vercelignore` keeps `legacy/`, `supabase/` and `tests/` out of the upload. Without it, Vercel can pick up the old Python app and fail with `500 FUNCTION_INVOCATION_FAILED`.

1. In Vercel, go to Project > Settings > Build and Deployment. Leave **Root Directory** empty (the repo root) and set **Framework Preset** to *Other*. `vercel.json` supplies everything else.
2. Commit `web/config.js` with your project URL and **publishable** key. It is meant to be public.
3. In Supabase, go to Authentication > URL Configuration. Set the **Site URL** to your Vercel URL, and add `https://<your-app>.vercel.app/**` under **Redirect URLs** so confirmation and magic-link emails return to the dashboard.
4. Optional: lock the function's CORS to the dashboard with `supabase secrets set ALLOWED_ORIGIN=https://<your-app>.vercel.app`.

## API keys

Supabase is retiring the legacy JWT-based `anon` and `service_role` keys in early 2027. This app uses the new keys:

| Where | Key | How it gets there |
|---|---|---|
| Dashboard (`web/config.js`) | Publishable key `sb_publishable_…` | You paste it in. It is safe to expose because row-level security protects the data. |
| Edge Function `collect` | Secret key `sb_secret_…` | Supabase injects it automatically as `SUPABASE_SECRET_KEYS`. The function uses the key named `default`. |
| pg_cron → function | Neither | A separate shared `CRON_SECRET`, so the schedule is unaffected. |

The new keys aren't JWTs, which is why the function is deployed with `--no-verify-jwt`. It checks the signed-in user's access token itself.

If no secret key exists yet, the function falls back to the legacy `service_role` key and logs a warning. To finish migrating:

1. Create both keys.
2. Update `web/config.js`.
3. Redeploy the function.
4. Check that **Run now** works, then turn off the legacy keys in the dashboard.

## Team access

- The first account to sign up is made an admin automatically.
- Admins add people on the **Settings** tab. Each person has to sign up first; the admin then enters their email and picks a role.
- An admin can also set **Auto-approve sign-ups from this email domain**. New accounts with a matching email address then become members automatically once they confirm their email.
- Anyone else who signs up sees a "Waiting for access" screen and cannot read any data, because row-level security blocks every table for non-members.
- Members manage keywords, channels and feeds, and triage mentions. Only admins can change settings and manage members.

### Sign in with Microsoft

The sign-in page has a **Sign in with Microsoft** button for REstack Microsoft 365 work accounts. It uses Supabase Auth's Azure provider. Membership follows the same rules as email sign-up: the first account becomes admin, then anyone with an email in the allowed domain joins automatically and everyone else waits for an admin.

One-time setup (until it's done, the button says Microsoft sign-in isn't turned on):

1. **Register an app in Entra** (entra.microsoft.com > App registrations > New registration):
   - Name: *REstack Forecaster sign-in*.
   - Supported account types: **Accounts in this organizational directory only (single tenant)**.
   - Redirect URI (Web): `https://jukmvnfdnesnvikxbjgr.supabase.co/auth/v1/callback`.
   - Then go to Certificates & secrets > New client secret and copy its **Value**.
   - In Token configuration, add the optional claims **email** and **xms_edov** (ID token).
2. **Turn on the provider in Supabase** (Dashboard > Authentication > Sign In / Providers > Azure). Enter the Application (client) ID and the client secret value. For **Azure Tenant URL**, enter `https://login.microsoftonline.com/<your-tenant-id>` so that only REstack accounts can sign in.
3. **Allow the dashboard address** in Authentication > URL Configuration > Redirect URLs (for example `https://forecaster-khaki.vercel.app/**` and `http://127.0.0.1:3000/**`).

Use the single-tenant app and your tenant URL. Auto-approval trusts the email address, and accounts from other Microsoft tenants must not be able to sign in with an @restack.com address.

## Channels

| Channel | Credentials (Edge Function secrets) |
|---|---|
| Google News, Bing News, GDELT, Hacker News | none |
| Mastodon | none for hashtag timelines; `MASTODON_TOKEN` enables full-text search; `MASTODON_INSTANCE` |
| Reddit | `REDDIT_CLIENT_ID`, `REDDIT_CLIENT_SECRET` (free "script" app at reddit.com/prefs/apps) |
| Bluesky | `BLUESKY_HANDLE`, `BLUESKY_APP_PASSWORD` |
| YouTube | `YOUTUBE_API_KEY` |
| NewsAPI | `NEWSAPI_KEY` |
| X (Twitter) | `X_BEARER_TOKEN` (paid API tier) |
| Websites & RSS feeds | none; add them on the **Sources** tab |

The app skips any channel that has no credentials and marks it *needs key* on the dashboard. After you add a secret with `supabase secrets set`, the next run uses it; you don't need to redeploy. LinkedIn, Facebook and Instagram have no public search API, so they are not included.

**Channel health.** The **Channel health** card on the Sources tab shows how each channel has done over the last 7, 30 or 90 days:

- **Last worked:** the last run in which at least one of its searches (or, for websites, feed downloads) succeeded.
- **Failed searches:** how many failed out of how many were tried. Runs from before this release didn't count searches, so for those the card shows how many runs reported a problem.
- **Latest problem:** the most recent error message. The Logs tab has the full details.
- **Stories found** and **Mentions** in the period. A story reported by several outlets counts once.

The health column reads *Working* below 10% failed, *Some errors* from 10%, and *Failing* from 50%. It reads *Off* if the channel is switched off, *Needs key* if a credential is missing, and *Not run yet* if no run has used it. If time ran out before every search, the card also says how many were postponed to the next run. The numbers come from each run's summary; nothing new is stored. Migration `20261211000002_activity_and_source_health.sql` adds `source_health()`.

## How a run works

1. A run starts in one of two ways: a member clicks **Run now**, or the cron job calls the function and the interval set under Settings has passed.
2. The function records a `runs` row. A partial unique index allows only one run at a time. It then returns straight away and carries on in the background (`EdgeRuntime.waitUntil`).
3. Every enabled channel is searched for every enabled keyword, six requests at a time. Custom feeds are downloaded once and matched against all keywords.
4. Each result goes through four steps: exclude terms are applied, a sentiment score is added, the result is upserted with `ON CONFLICT DO NOTHING` on `(keyword_id, dedupe_key)`, and new rows are counted.
5. New mentions are grouped into stories, and Claude sorts the new stories (see [Stories and AI sorting](#stories-and-ai-sorting)).
6. The function deletes old mentions according to the retention setting (starred mentions are kept). If a webhook is configured, it posts a summary of the new mentions to Slack or Teams.

Edge Functions have a time limit, so the function stops starting new searches after `RUN_BUDGET_SECONDS` (default 120). Searches still going 10 seconds after that are stopped. It also starts no new searches once it has read `RUN_MAX_RESULTS` results (default 2000), because the platform limits processing time as well. Runs rotate: the `checks` table records when each keyword was last searched on each channel, and every run starts with the searches checked longest ago. Searches that don't fit are *deferred* (shown in the run history, not counted as errors) and go first in the next run. A long watchlist is therefore fully covered over a few scheduled runs. If a run is left marked as running for more than 15 minutes, it is marked *interrupted* when the next run or sort starts. Logs are saved every few seconds during a run, so an interrupted run still shows how far it got.

## Stories and AI sorting

**Grouping.** The same news usually arrives from many outlets. After each run, every new mention is grouped into a *story* for its company (`stories` table, `mentions.story_id`). Two items are the same story when their headlines share most of their significant words and they were published within 3 days of each other. The comparison ignores the company's own name, filler words and the outlet name, and it reduces word forms to a common stem, so "acquires" and "acquisition" match. Grouping never crosses companies. The logic is in `supabase/functions/_shared/stories.ts`.

The dashboard shows each story once (**Group same story**), with an **Also reported…** link that lists the other outlets. Read/unread applies to the whole story. Email digests list each story once, followed by "Also reported by".

**AI sorting.** When the `ANTHROPIC_API_KEY` function secret is set, Claude (model `claude-opus-5-5`, low effort) reads each new story's headlines and snippet, then records:

- whether it is really about a deal involving the company
- the kind of deal: acquisition, merger, funding round, sale, IPO, joint venture, debt financing, property deal or other
- the stage: rumoured, announced, completed or cancelled
- the amount, as the story states it
- the other party
- a one-sentence summary

Stories go to Claude in batches of 12. If Claude declines a batch, the API re-runs it on the fallback model Anthropic recommends (server-side fallback). The prompt and response schema are in `supabase/functions/_shared/triage.ts`.

- **Dashboard.** **Hide non-deals** (on by default) hides stories Claude sorted as not about a deal. Stories it hasn't sorted yet stay visible. Filter by deal type, and see the figures on the **Stories** tile.
- **Email digests.** Stories set aside as not about a deal are left out of digests, which end with a count of what was set aside. If every story was set aside, no email is sent. The run history then says "No new deal stories".
- **Claude connector.** `search_stories` returns one row per story with `deal`, `ai_summary` and `outlets_reporting`, and accepts `deals_only` and `deal_type`. `story_stats` adds deal counts.

Sorting runs after the searches. A run's searches, sorting and email all have to fit within the function's time limit (`FUNCTION_TIME_LIMIT_SECONDS`): 150 seconds on Supabase's free plan, which is the default, or 400 on paid plans. The last 25 seconds are kept for email. With sorting on, sorting gets up to `TRIAGE_BUDGET_SECONDS` (default 45). Searches get the rest, up to `RUN_BUDGET_SECONDS`, which with the free-plan defaults is 80 seconds. The searches that don't fit move to the next run, as usual. On a paid plan, set `FUNCTION_TIME_LIMIT_SECONDS=400` to give each run more time. Each run sorts up to `TRIAGE_MAX_STORIES` stories (default 120). Stories that don't fit, or whose batch failed, are sorted on a later run. A story whose batch fails 3 times is marked *failed* and stays visible. Without an API key, stories are still grouped but not sorted.

**Correcting Claude.** When Claude gets a story wrong, use **✕ Not a deal**, **✓ It's a deal** or **Change deal type** on the story in the dashboard. You can add an optional reason. The correction replaces Claude's verdict everywhere: the dashboard and its filters, activity scores, email digests and briefs, and the Claude connector. Claude never overwrites it. The pill shows *· corrected*; hover over it to see who corrected the story, when and why. **Undo correction** goes back to Claude's verdict. If the story was corrected before Claude sorted it, Undo returns it to *not sorted yet*. Every correction is written to the Logs tab (source `review`).

Corrections also teach Claude. Each sorting request includes up to 12 recent corrections from the last 180 days, with the batch's own companies first. Each one shows the headline, what Claude said, the correct answer and the reason given. Claude follows the same judgement for similar stories. Migration `20261214000000_story_feedback.sql` adds this feature (`review_story()`, `undo_story_review()`, `triage_examples()`).

Mentions collected before this feature have no story. **Settings > AI sorting > Sort the last 7 days now** groups them, then sorts every story that is still waiting. This button also tells you whether sorting is on and how many stories are waiting.

To turn sorting on:

1. Create an API key in the [Claude Console](https://platform.claude.com/).
2. Add `ANTHROPIC_API_KEY=sk-ant-…` to `supabase/functions/.env`.
3. Run `npm run secrets:set`.

To turn it off, unset the secret with `supabase secrets unset ANTHROPIC_API_KEY`.

**Cost.** Each batch of 12 stories is one request of roughly 3,000 input tokens and 1,500 output tokens, about $0.045 at Claude Opus 5.5 prices ($4 per million input tokens, $20 per million output tokens). A run with 100 new stories costs about $0.40.

## Watchlist

The **Watchlist** tab tracks companies. A company is a keyword of kind `company`, with a category, ticker and region. It is searched on every channel like any other keyword. Migration `20261209000005_watchlist.sql` seeds 77 major real estate and related companies in Canada and the US: portals and proptech, brokerages, commercial real estate services, REITs, investors and operators, homebuilders and developers, and mortgage and title. Add, pause or remove companies on the tab. Names that are also everyday words (Compass, Century 21) come with exclusions.

**Default watchlist.** Choose a list on the Watchlist tab and click **☆ Make default**. That list (or *All companies*) then opens on the Dashboard and the Watchlist tab each time you sign in, on any device. Each person has their own default. Click **★ Default** to clear it, and the list you used last on that browser opens instead. Migration `20261209000015_default_watchlist.sql` adds this.

For a period of 7, 30 or 90 days, each company shows:

- mentions, and the change against the previous period of the same length;
- a daily sparkline and the sentiment split;
- its top keywords: which of your keywords its stories contained, and how often;
- its busiest channel and its last mention.

**Named watchlists.** Pick a list at the top of the tab, or *All companies*. **New watchlist** creates a list, optionally starting with the companies currently shown. **Rename** changes a list's name and description, and **Delete** removes the list but keeps its companies. A company can be on several lists. Adding a name that is already tracked puts that company on the current list; a new name creates the company. **Remove** on a row takes a company off the current list. In *All companies*, **Delete** stops tracking it. **Run this watchlist** collects only the active companies on that list. The run history shows which list ran. Migration `20261209000008_named_watchlists.sql` turns the seeded companies into the list "Real estate companies".

**Choosing a list everywhere.** The list you pick on the Watchlist tab or in the Dashboard's watchlist dropdown is shared. The dashboard then shows only that list's mentions. **Run now** in the header becomes **Run watchlist** and collects only that list. Choose *All watchlists* to see everything; **Run now** then collects the companies on active lists.

**Active and paused lists.** Each list has an *Active* switch. Scheduled runs and *Run everything* collect the companies on at least one active list. Companies only on paused lists, or on no list, are skipped. Running a paused list yourself still collects it. Migration `20261209000009_watchlist_filter_and_enabled.sql` adds this, through `collection_keywords()` and a `watchlist_id` filter in `filtered_mentions()`.

**Mentions** opens the dashboard filtered to the company. A keyword chip opens that company's stories containing the keyword.

**Dashboard filters.** Besides company, channel, sentiment and deal type, the dashboard filters by:

- **Keyword** (*Any keyword*): only stories that contain that keyword, such as *acquisition* or *private equity*.
- **Dates:** *From* and *To* show stories between two dates, inclusive, in your time zone. They replace the 24h / 7d / 30d / 90d buttons until you choose one of those or click **Clear dates**.

The mention list is grouped by day, newest first. Click a day's heading to show only that day. The tiles, charts, CSV export and **Mark all read** use the same filters. Migration `20261211000003_mention_topic_and_date_filters.sql` adds them to `filtered_mentions()`. Until it is pushed, the list still filters, but the tiles and charts ignore the keyword and dates.

**Companies are collected only with your keywords.** A story is stored only when it names a watchlist company *and* contains at least one active keyword from the Keywords tab (for example *acquisition* or *funding round*). General company news is not collected, and keywords are not searched on their own.
- Google News, Bing News, GDELT, NewsAPI, Reddit, YouTube and X search for `"Company" (keyword OR keyword …)`.
- Hacker News, Mastodon, Bluesky and your website feeds search for the company, and the app keeps only results containing a keyword.
- Each mention records the keywords it matched (`mentions.matched`). These show as chips on the dashboard and in exports.
- A keyword's exclusions stop it from counting in a story.
- With no active keywords, runs collect nothing.

Migration `20261209000010_company_with_keywords.sql` adds this.

**Other names and tickers.** A company can have up to 10 other names (`keywords.aliases`): a fund or brand it runs, a former name, or a short name, such as *BREIT* and *Blackstone Real Estate* for Blackstone. Add them in the **Other names** field when you add a company, or later with **Names** on its row. **Names** also edits the ticker and exclusions. The other names show under the company and work in the table's search box.

- Google News, Bing News, GDELT, NewsAPI, Reddit, YouTube and X search for any of the names in one query: `(Blackstone OR BREIT OR "Blackstone Real Estate") (keyword OR keyword …)`. A company with other names costs no extra requests. GDELT leaves out names shorter than 3 characters, which it rejects.
- Hacker News, Mastodon and Bluesky have no OR search, so they search the main name only.
- Your own sites and feeds keep a story that uses any of the names. They also keep one that writes the ticker the way markets do: `$BX`, `NYSE: BX`, `(NYSE:BX)` or `(BX)`. Ticker matching is case-sensitive and never matches the bare letters, so "the bx line" doesn't count.
- Story grouping ignores every name of the company when it compares headlines, so "BREIT sells…" and "Blackstone sells…" group together.
- Claude is told the other names and the ticker, so a story about BREIT counts as a Blackstone deal.
- In the Claude connector, `search_stories` and `story_stats` find a company by any of its names, and `list_companies` lists them as `also_known_as`.

Short or common names bring in unrelated stories, so add exclusions for them or leave them out. New names are used from the next run. Migration `20261211000001_company_aliases.sql` adds this, and `collection_keywords()` returns each company's names and ticker.

**Activity.** The watchlist's **Activity** column compares each company's stories in the last 7 days with its usual week, which is the average of the weeks before (up to 8 weeks, from when it was added and within the clearing period). A story reported by several outlets counts once, and stories Claude set aside as not deals don't count.

| Level | When |
|---|---|
| ▲ Spike | at least 3 stories and about 2.5 times the usual week or more |
| ▲ Above usual | at least 2 stories and about 1.5 times the usual week or more |
| ▼ Quiet | no stories this week, though it usually has at least 1 |
| New | less than 2 weeks of history, so there's no usual level yet |
| Usual | anything else |

Tick **Busier than usual** to show only spikes and above-usual companies. The CSV export has the same numbers. Email digests name the companies that are busier than usual (up to 5), and the Claude connector's `watchlist_overview` returns each company's `activity` and a `busier_than_usual` list. Migration `20261211000002_activity_and_source_health.sql` adds `company_activity()`.

## Schedule and clearing data

- **Schedule** (Settings): choose *Off*, *Every few minutes* (5 to 1440), or *Daily at set times*, with one or more times in a chosen time zone. Daylight-saving changes are handled. pg_cron checks every 5 minutes whether a run is due, so runs start within about 5 minutes of the set time. If a daily time is missed, for example while the project was paused, it is made up if the scheduler checks in within 6 hours.
- **Scheduler status** (next to the Schedule heading) shows whether the scheduler is set up and when it last checked in.
- **Clear collected data** (admins only, at the bottom of Settings) permanently deletes collected mentions. You can keep starred mentions, and also clear the run history and logs. Keywords, channels, websites, settings and members are kept. You confirm by typing DELETE, and the clearing is recorded in the Logs tab.

## Watchlist schedules and email

On the Watchlist tab, choose a list. Its **Schedule & email** card sets:

- **Schedule:** *Off*, *Repeat* (every 30 minutes to 24 hours), or *Daily at set times* in a time zone. pg_cron checks every 5 minutes. When several schedules are due, the list that has waited longest runs first and the others follow on the next ticks. Only one run happens at a time. Paused lists don't run on their schedule. The global schedule in Settings still applies to all active lists; set it to *Off* if you only want per-list schedules.
- **Email new stories to:** comma-separated addresses, up to 50. After each run of the list, scheduled or *Run this watchlist*, that finds new stories, recipients get one email:
  - **Subject:** the list name, the number of new stories and the companies covered.
  - **Summary:** 2-3 lines covering how many stories, from how many sources, the most covered companies, the top keywords and the tone.
  - **Stories:** each new headline linked to the article, grouped by company, with source, date and matched keywords.

  Runs that find nothing send no email. The run history shows each run's email outcome. **Send test email** sends a sample built from the list's stories of the last 7 days. **Send email now** emails the list's stories right away, for one of these periods: *new since the last email* (or the last 7 days if the list has never emailed), the last 24 hours, the last 7 days or the last 30 days. If there's nothing to send, nothing is sent. Each list remembers when it last emailed (`watchlists.last_email_at`, migration `20261209000013`), so *new since the last email* skips stories already sent, whether by a scheduled digest or a manual send.

Emails are sent through **Microsoft 365** (Microsoft Graph `sendMail`, app-only). One-time setup by a Microsoft 365 admin:

1. In Microsoft Entra admin center, go to **App registrations** > **New registration**. Name it, for example, "REstack Forecaster mail". Choose single tenant.
2. Under **API permissions** > **Add** > **Microsoft Graph** > **Application permissions**, add **Mail.Send**. Then click **Grant admin consent**.
3. Under **Certificates & secrets**, create a **client secret** and copy its value.
4. Choose the sending mailbox, for example a shared mailbox `forecaster@restack.com`. Mail.Send as an application permission can send as any mailbox in the tenant. To restrict it to this mailbox, an Exchange admin can add an [application access policy](https://learn.microsoft.com/graph/auth-limit-mailbox-access) or an RBAC for Applications scope.
5. Enter the details in the app: **Settings > Email (Microsoft 365)**. This is admin only. Enter the tenant ID, the application (client) ID, the client secret and the sending mailbox. The client secret is stored encrypted in Supabase Vault (`forecaster_m365_client_secret`) and is never shown again. To replace it, paste a new one; leave the field blank to keep the stored one. Alternatively, set function secrets, which take precedence over the in-app settings. A redeploy isn't needed:

   ```bash
   npx supabase secrets set M365_TENANT_ID=<tenant id> M365_CLIENT_ID=<application (client) id>      M365_CLIENT_SECRET=<secret value> M365_SENDER=forecaster@restack.com APP_URL=https://forecaster-khaki.vercel.app
   ```

The Watchlist card shows *Email on · sends from …* once the four `M365_*` secrets are set. Client secrets expire; when one does, emails fail with "Microsoft sign-in failed". The failure is shown in the run history and the Logs tab. Create a new secret and set `M365_CLIENT_SECRET` again.

Migration `20261209000011_watchlist_schedule_email.sql` adds the schedule and recipient columns.

### Brief written by Claude

Each list's **Brief** card sends a short report written by Claude, separate from the per-run digest:

- **When:** the days of the week you tick, at one time, in a time zone you choose. For a weekly brief, tick one day, for example Monday 08:00.
- **To:** its own recipients, up to 50. They can differ from the digest's recipients. **Use the same recipients as the email above** copies those addresses.
- **What:** the list's stories since the last brief. The first brief covers the last 7 days, and a brief never reaches back more than 31 days. Claude (model `claude-opus-5-5`, medium effort) writes:
  - a headline naming the main development
  - a 2–4 sentence overview
  - up to 6 key deals, each with a one-line reason and a link to the article
  - themes and items to watch, when there are any

  The email also gives the figures (stories, deals, not sorted yet, set aside), names the companies busier than usual, and lists the other stories with links. Stories set aside as not deals are left out.
- **Without Claude:** if `ANTHROPIC_API_KEY` isn't set or Claude fails, the brief still goes out with the figures and the deal list, and says why Claude's summary is missing. A quiet period still sends a short "no new stories" brief.

The scheduler checks every 5 minutes. A due brief goes out before any collection run, which then starts on the next tick. Each scheduled brief is tried once per slot, so a failing send isn't retried every 5 minutes. The card shows the last attempt's outcome. Paused lists send no brief. **Send test brief** sends a `[Test]` brief of the last 7 days to the brief's recipients. **Send brief now** sends the real brief at once, covering the period since the last brief. Migration `20261214000001_watchlist_brief.sql` adds the `brief_*` columns. The writing prompt and the email layout are in `supabase/functions/_shared/brief.ts`.

**Cost:** one request per brief, roughly 10,000–20,000 input tokens and 2,000 output tokens: about $0.10 at Claude Opus 5.5 prices.

## Logs and errors

- **Logs tab:** collector activity from the last 30 days. It covers run start and finish, failed searches and feeds, channels skipped for missing keys, save errors, webhook results, and sign-ins refused because the cron secret doesn't match. You can filter by level, run or text, and click an entry to see its details. Settings > Recent runs has a **Logs** link for each run.
- **Settings changes (audit trail):** every change to Settings, watchlists and their companies, keywords and companies, channels, sites, team members and Claude tokens is logged with who made it and what changed (before → after), whether it was made in the dashboard, in the SQL editor or by a function. Choose **Settings changes** in the Logs tab filter. Open an entry to see the full details. The webhook URL and token hashes are never shown. Clearing collected data keeps these entries. Migration `20261209000018_audit_settings_changes.sql` adds them.
- **Function logs:** the same entries, plus per-search debug lines, go to Supabase Dashboard > Edge Functions > collect > Logs as JSON.
- **Dashboard errors** appear in a red banner that stays until you dismiss it. The banner says what failed and why, and has a *Technical details* section with the Postgres error code or HTTP status. Common causes get a plain explanation: the function isn't deployed, the session has expired, or you don't have permission. Each error is also written to the browser console.
- **Problem runs:** if the last run failed, finished with errors or was interrupted, a notice appears on the Dashboard with a link to that run's logs.

## Using with Claude

### Claude Code on this repository

- `CLAUDE.md` tells Claude Code how the project is laid out, which commands to run and which rules to follow (append-only migrations, no secrets in `web/`, ask before deploying).
- `.github/workflows/test.yml` runs `npm test` and `node --check web/app.js` on every pull request and every push to `master`.
- `.github/workflows/claude.yml` lets you mention `@claude` in an issue or pull request comment to have Claude answer, review or make the change on a branch. To turn it on:
  1. Install the [Claude GitHub App](https://github.com/apps/claude) on the repository (or run `/install-github-app` in Claude Code).
  2. In the repository's Settings > Secrets and variables > Actions, add an `ANTHROPIC_API_KEY` secret.
- To use Claude Code on the web (claude.ai/code), the Claude GitHub App must have access to the repository so it shows up in the repository picker.

### Claude connector for Forecaster data

The `mcp` Edge Function lets Claude read Forecaster data: watchlists, stories, companies, keywords and recent runs. The only thing it can change is starting a run (below).

1. In the dashboard, go to Settings > Connect Claude, enter a name (for example *My laptop*) and click **Create token**. Copy the token straight away. It is shown only once and is stored only as a hash.
2. Add the connector:
   - **Claude Code:** run the command shown under the token:
     ```bash
     claude mcp add --transport http restack-forecaster https://<project-ref>.supabase.co/functions/v1/mcp --header "Authorization: Bearer fc_…"
     ```
   - **Claude Desktop:** paste the JSON shown under the token into `claude_desktop_config.json`. It uses `npx mcp-remote`, so Node must be installed.
3. Ask Claude things like *"What acquisition news came up for the Real estate watchlist this week?"*

**Default watchlist for Claude.** When a prompt doesn't name a watchlist (*"Any acquisition news this week?"*), Claude uses a default:

1. **Your default**, if you set one. Choose a list in Settings > Connect Claude and click **Use as my default**. This is the same default as **☆ Make default** on the Watchlist tab.
2. **Otherwise the team default.** An admin sets it in the same place with **Use as team default**. GitHub requests use it unless the commenter's email belongs to a member who has their own default.
3. **Otherwise the first watchlist** in name order, the same list the dashboard opens on when nothing is chosen.

Claude says which default it used. To look across every company, name "all" (*"…across all watchlists"*). Naming a company searches that company on every list. For counts and breakdowns, Claude uses the `story_stats` tool, which gives the same figures as the dashboard for the same filters. Story searches report the full total, not just the page returned. Migration `20261209000017_team_default_watchlist.sql` adds the team default.

**Run a watchlist and email me.** Claude can also start a run of one watchlist and email you a digest of its stories (for example *"Run the US and Canada watchlist and email me the last 3 days"*). This works only if the **allowed email domain** is set in Settings and your email is in that domain. The digest always goes to the person asking, never to another address. The list's usual recipients also get their normal email when the run finishes. The run appears in Settings > Recent runs as *claude*, with who asked.

**From GitHub (@claude).** An admin can let the `@claude` GitHub Action do the same for whoever comments:

1. In Settings > Connect Claude, choose **GitHub Action token** and create it.
2. In the repository's Settings > Secrets and variables > Actions, add the secret `FORECASTER_TOKEN` (the token) and the variable `FORECASTER_MCP_URL` (the connector address shown with the token).
3. Optionally add a variable `FORECASTER_EMAILS` that maps GitHub logins to work emails, for example `{"lakscode": "name@restack.com"}`. Otherwise the commenter's public GitHub email is used.

The workflow finds the commenter's email and sends it to Forecaster in a header that Claude can't change. Forecaster then checks it against the allowed domain. If no email is found, or it's outside the domain, the run is refused and Claude says why. A GitHub Action token stops working if the admin who created it stops being an admin.

A token works only while its owner is still a team member. Revoke a token from the same card. Each person can have up to 20 active tokens. Custom connectors on claude.ai (web) need OAuth sign-in, which this connector doesn't support yet. Use Claude Code or Claude Desktop instead.

Migrations `20261209000014_api_tokens.sql` and `20261209000016_claude_run_requests.sql` add the tokens, GitHub Action tokens and Claude-requested runs.

## Development

```
supabase/
  migrations/…_init.sql      schema, RLS, RPCs (filtered_mentions, mention_stats, mark_mentions_read), cron job
  functions/collect/index.ts HTTP entry: auth, cron check, Supabase-backed store, email actions
  functions/mcp/index.ts     Claude connector: API-token auth, read-only tools
  functions/_shared/         dependency-free logic: collectors, feed parser, runner, text, email, MCP
  setup/vault.sql            one-time schedule secrets
web/                         static dashboard (index.html, app.js, styles.css, config.js)
tests/                       unit and run tests for the shared logic (collect, mcp)
legacy/python/               the earlier self-hosted FastAPI version (no longer used)
```

- `npm test` runs the tests with Node 23.6 or later (CI uses Node 24), which runs TypeScript directly. You don't need to install anything.
- To add a channel, add a `Collector` in `functions/_shared/collectors.ts`, register it in `COLLECTORS`, and add its key to the `sources` seed in a new migration.
- Sentiment comes from a small word-list scorer with negation handling. It is good enough for sorting a feed but is not a substitute for a model.
