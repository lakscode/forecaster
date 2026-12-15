// Edge Function "collect".
//   POST {action: "run", keyword_id?, watchlist_id?}  start a collection run (signed-in member, or pg_cron with x-cron-secret)
//   POST {action: "sources"}           channel catalogue with "configured" flags (signed-in member)
//   POST {action: "email_status"}      is Microsoft 365 email set up? (signed-in member)
//   POST {action: "test_email", watchlist_id}  send a [Test] digest of the list's last 7 days to its recipients
//   POST {action: "send_email", watchlist_id, period: "since_last"|"1"|"7"|"30"}  email the list's stories now
//   POST {action: "send_brief", watchlist_id, test?}  write the list's brief with Claude and email it to the brief's
//        recipients now (test: [Test] subject, doesn't move "last sent"); the scheduler sends briefs when due
//   POST {action: "ai_status"}         is AI sorting set up, and how many stories wait for it? (signed-in member)
//   POST {action: "organize", days?}   group the last `days` (default 7) of ungrouped mentions into stories and
//        sort pending stories with Claude, in the background (signed-in member)
//   POST {action: "claude_run", watchlist_id, requester, days, via}  run a list for a Claude request and email
//        the requester the list's stories; only from the "mcp" function (x-forecaster-internal = the secret key)
// Deployed with --no-verify-jwt because pg_cron authenticates with a shared secret instead of a JWT;
// user requests are verified below.
import Anthropic from "npm:@anthropic-ai/sdk@1";
import { createClient, type SupabaseClient } from "npm:@supabase/supabase-js@2";
import { checkRequesterEmail, readBearer, safeEqual } from "../_shared/auth.ts";
import { catalogue, type Ctx } from "../_shared/collectors.ts";
import { isDue as scheduleDue, type Schedule } from "../_shared/schedule.ts";
import { type Activity, buildDigest, digestEntries, emailConfig, sendMail, type StoryInfo } from "../_shared/email.ts";
import { errorDetails, type LogEntry, Logger } from "../_shared/log.ts";
import { briefInput, buildBriefEmail, periodLabel, writeBrief } from "../_shared/brief.ts";
import { type MentionRow, runCollection, SEARCH_GRACE_MS, type Store } from "../_shared/runner.ts";
import { groupStories, type GroupItem } from "../_shared/stories.ts";
import { type Classify, type ClaudeReply, TRIAGE_MODEL, triageStories } from "../_shared/triage.ts";

declare const EdgeRuntime: { waitUntil(p: Promise<unknown>): void };

const SUPABASE_URL = Deno.env.get("SUPABASE_URL")!;

/**
 * Server-side key for the function's database writes. Uses the new secret API key, which Supabase injects as
 * SUPABASE_SECRET_KEYS = {"default": "sb_secret_…", …}. Falls back to the legacy service_role JWT
 * (retired in 2027) so the function keeps working on projects that have not created secret keys yet.
 */
function secretKey(): string {
  const raw = Deno.env.get("SUPABASE_SECRET_KEYS");
  if (raw) {
    try {
      const keys = JSON.parse(raw) as Record<string, string>;
      const key = keys.default ?? Object.values(keys)[0];
      if (key) return key;
    } catch {
      console.error("SUPABASE_SECRET_KEYS is not valid JSON");
    }
  }
  const legacy = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
  if (legacy) {
    console.warn("Using the legacy service_role key. Create a secret API key in the dashboard before legacy keys are retired.");
    return legacy;
  }
  throw new Error("No secret API key available: create one under Project Settings > API Keys");
}

const CRON_SECRET = Deno.env.get("CRON_SECRET") ?? "";
const BUDGET_MS = Number(Deno.env.get("RUN_BUDGET_SECONDS") ?? "120") * 1000;
const TRIAGE_BUDGET_MS = Number(Deno.env.get("TRIAGE_BUDGET_SECONDS") ?? "45") * 1000;
// The platform stops a function after this long (150 s on Supabase's free plan, 400 s on paid plans).
const TIME_LIMIT_MS = Number(Deno.env.get("FUNCTION_TIME_LIMIT_SECONDS") ?? "150") * 1000;
// Results one run reads before it leaves the remaining searches to the next run. Reading them takes processing
// (CPU) time, which the platform also limits: a run of 107 searches per channel was stopped for it.
const MAX_RESULTS = Number(Deno.env.get("RUN_MAX_RESULTS") ?? "2000");
// Kept free at the end of a run for emailing the digest and saving the result.
const RESERVE_MS = 25_000;

/**
 * Split one function invocation's time: searches, then Claude sorting, then email, all before the platform's
 * limit. With sorting on, searches get less time (rotation covers the rest on later runs).
 */
function runBudgets(startedAt: number, ai: boolean) {
  const usable = Math.max(30_000, TIME_LIMIT_MS - RESERVE_MS - (Date.now() - startedAt));
  const triage = ai ? Math.min(TRIAGE_BUDGET_MS, Math.floor(usable / 2)) : 0;
  return {
    maxResults: MAX_RESULTS,
    // Searches may run over by the grace time; with sorting on, that comes out of sorting's share.
    budgetMs: Math.min(BUDGET_MS, usable - Math.max(triage, SEARCH_GRACE_MS)),
    triageBudgetMs: triage,
    triageDeadline: Date.now() + usable,
  };
}
const TRIAGE_MAX_STORIES = Number(Deno.env.get("TRIAGE_MAX_STORIES") ?? "120");

/**
 * AI sorting with Claude, when ANTHROPIC_API_KEY is set as a function secret; otherwise undefined and runs
 * only group stories. Each request has its own time limit so one slow answer can't hold a run.
 */
function claudeClassifier(): Classify | undefined {
  const apiKey = Deno.env.get("ANTHROPIC_API_KEY");
  if (!apiKey) return undefined;
  // No SDK retries: a failed batch is retried on a later run, and a retry could overrun the function's time limit.
  const client = new Anthropic({ apiKey, maxRetries: 0 });
  // triageRequest() builds the Messages API body (beta endpoint, for the server-side fallback), sent as is.
  return async (request, { timeoutMs }) =>
    (await client.beta.messages.create(request as never, { timeout: timeoutMs })) as unknown as ClaudeReply;
}

const CORS = {
  "Access-Control-Allow-Origin": Deno.env.get("ALLOWED_ORIGIN") ?? "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { ...CORS, "Content-Type": "application/json" } });


function supabaseStore(db: SupabaseClient): Store {
  const must = <T>(r: { data: T; error: { message: string } | null }): T => {
    if (r.error) throw new Error(r.error.message);
    return r.data;
  };
  return {
    async keywords(keywordId, watchlistId) {
      // Topics plus companies on active watchlists, or one keyword, or one list (see collection_keywords()).
      return must(await db.rpc("collection_keywords", { p_keyword_id: keywordId ?? null, p_watchlist_id: watchlistId ?? null })) as
        Array<{ id: number; term: string; exclude: string; aliases?: string[]; ticker?: string }>;
    },
    async topics() {
      return must(await db.from("keywords").select("id, term, exclude").eq("kind", "topic").eq("enabled", true));
    },
    async enabledSources() {
      return new Set(must(await db.from("sources").select("key").eq("enabled", true)).map((r) => r.key));
    },
    async feeds() {
      return must(await db.from("feeds").select("id, name, url, kind").eq("enabled", true));
    },
    async insertMentions(rows) {
      if (!rows.length) return [];
      const r = await db.from("mentions")
        .upsert(rows, { onConflict: "keyword_id,dedupe_key", ignoreDuplicates: true })
        .select("id, keyword_id, source, source_name, title, url, snippet, author, published_at, sentiment, sentiment_label, dedupe_key, matched");
      return must(r) as MentionRow[];
    },
    async settings() {
      return must(await db.from("app_settings").select("retention_days, webhook_url").eq("id", 1).single());
    },
    async purgeOlderThan(days) {
      const logCutoff = new Date(Date.now() - 30 * 86_400_000).toISOString();
      must(await db.from("logs").delete().lt("created_at", logCutoff));
      if (days <= 0) return;
      const cutoff = new Date(Date.now() - days * 86_400_000).toISOString();
      must(await db.from("mentions").delete().eq("starred", false).lt("fetched_at", cutoff));
    },
    async finishRun(runId, status, newMentions, summary) {
      must(await db.from("runs").update({
        status, new_mentions: newMentions, summary, finished_at: new Date().toISOString(),
      }).eq("id", runId));
    },
    async lastChecks() {
      // keywords × channels can pass the API's 1000-row page, so read it in pages.
      const out = new Map<string, number>();
      for (let from = 0; ; from += 1000) {
        const rows = must(await db.from("checks").select("keyword_id, source, last_checked_at")
          .order("keyword_id").order("source").range(from, from + 999)) as
          Array<{ keyword_id: number; source: string; last_checked_at: string }>;
        for (const r of rows) out.set(`${r.keyword_id}:${r.source}`, Date.parse(r.last_checked_at));
        if (rows.length < 1000) return out;
      }
    },
    async groupingCandidates(keywordIds, sinceIso) {
      const out: GroupItem[] = [];
      for (let i = 0; i < keywordIds.length; i += 100) {
        for (let from = 0; from < 5000; from += 1000) {
          const rows = must(await db.from("mentions").select("id, keyword_id, title, ts, story_id")
            .in("keyword_id", keywordIds.slice(i, i + 100)).gte("ts", sinceIso)
            .order("id").range(from, from + 999)) as Array<{ id: number; keyword_id: number; title: string; ts: string; story_id: number | null }>;
          out.push(...rows.map((r) => ({ ...r, ts: Date.parse(r.ts) })));
          if (rows.length < 1000) break;
        }
      }
      return out;
    },
    async applyStoryPlan(plan) {
      if (!plan.join.length && !plan.create.length) return [];
      return (must(await db.rpc("assign_stories", { p_join: plan.join, p_new: plan.create })) ?? []) as number[];
    },
    async pendingStories(limit) {
      return must(await db.rpc("stories_to_triage", { p_limit: limit })) ?? [];
    },
    async saveTriage(results, model) {
      must(await db.rpc("save_triage", { p: results, p_model: model }));
    },
    async triageFailed(ids, error) {
      must(await db.rpc("triage_failed", { p_ids: ids, p_error: error }));
    },
    async triageExamples(limit) {
      const res = await db.rpc("triage_examples", { p_limit: limit });
      if (res.error?.code === "PGRST202") return []; // database without migration 20261214000000 yet
      return must(res) ?? [];
    },
    async markChecked(pairs) {
      const now = new Date().toISOString();
      for (let i = 0; i < pairs.length; i += 500) {
        must(await db.from("checks").upsert(
          pairs.slice(i, i + 500).map((p) => ({ ...p, last_checked_at: now })),
          { onConflict: "keyword_id,source" },
        ));
      }
    },
  };
}

/** For cron calls: is a run due under the schedule in app_settings? Also records that the scheduler checked in. */
/**
 * For cron calls: which run is due? A watchlist whose own schedule is due (the one waiting longest first),
 * otherwise the global schedule in app_settings. One run at a time, so other due lists go on later ticks.
 * Also records that the scheduler checked in.
 */
async function dueJob(db: SupabaseClient): Promise<{ watchlistId: number | null; name: string } | null> {
  const now = new Date();
  await db.from("app_settings").update({ last_cron_at: now.toISOString() }).eq("id", 1);

  const { data: lists } = await db.from("watchlists")
    .select("id, name, schedule_mode, interval_minutes, daily_times, timezone").eq("enabled", true).neq("schedule_mode", "off");
  const due: Array<{ id: number; name: string; last: number }> = [];
  for (const l of lists ?? []) {
    const { data: last } = await db.from("runs").select("started_at").eq("watchlist_id", l.id).eq("trigger", "cron")
      .order("started_at", { ascending: false }).limit(1).maybeSingle();
    const lastAt = last ? new Date(last.started_at) : null;
    if (scheduleDue(l as Schedule, lastAt, now)) due.push({ id: l.id, name: l.name, last: lastAt?.getTime() ?? 0 });
  }
  due.sort((a, b) => a.last - b.last);
  if (due.length) return { watchlistId: due[0].id, name: due[0].name };

  const { data: s } = await db.from("app_settings")
    .select("schedule_mode, interval_minutes, daily_times, timezone").eq("id", 1).single();
  if (!s || s.schedule_mode === "off") return null;
  const { data: last } = await db.from("runs").select("started_at").is("watchlist_id", null)
    .order("started_at", { ascending: false }).limit(1).maybeSingle();
  return scheduleDue(s as Schedule, last ? new Date(last.started_at) : null, now) ? { watchlistId: null, name: "" } : null;
}

/**
 * Microsoft 365 settings: function secrets (M365_*) if set, otherwise what an admin saved in Settings > Email
 * (app_settings columns, client secret in Vault).
 */
async function mailEnv(db: SupabaseClient, env: Record<string, string>): Promise<Record<string, string>> {
  if (emailConfig(env).configured) return env;
  const [{ data: s }, { data: secret }] = await Promise.all([
    db.from("app_settings").select("m365_tenant_id, m365_client_id, m365_sender").eq("id", 1).maybeSingle(),
    db.rpc("email_client_secret"),
  ]);
  return {
    ...env,
    M365_TENANT_ID: env.M365_TENANT_ID || s?.m365_tenant_id || "",
    M365_CLIENT_ID: env.M365_CLIENT_ID || s?.m365_client_id || "",
    M365_SENDER: env.M365_SENDER || s?.m365_sender || "",
    M365_CLIENT_SECRET: env.M365_CLIENT_SECRET || (typeof secret === "string" ? secret : ""),
  };
}
const NOT_SET_UP = "Email isn't set up yet: an admin can enter the Microsoft 365 details in Settings > Email.";

/** After a watchlist run: email the new stories to the list's recipients and record the outcome on the run. */
async function emailWatchlist(db: SupabaseClient, ctx: Ctx, log: Logger, runId: number, watchlistId: number, rows: MentionRow[]) {
  let status = "";
  try {
    const { data: wl } = await db.from("watchlists").select("name, email_to").eq("id", watchlistId).maybeSingle();
    const to: string[] = wl?.email_to ?? [];
    if (!wl || !to.length) return;
    if (!rows.length) {
      status = "No new stories: no email sent";
      return;
    }
    ctx = { ...ctx, env: await mailEnv(db, ctx.env) };
    const cfg = emailConfig(ctx.env);
    if (!cfg.configured) {
      status = "Not sent: email isn't set up (Settings > Email)";
      log.warn("email", `Digest for "${wl.name}" not sent: Microsoft 365 email isn't set up`, { missing: cfg.missing });
      return;
    }
    const stories = await storyInfo(db, rows);
    const { shown, setAside } = digestEntries(rows, stories);
    if (!shown.length) {
      status = `No new deal stories (Claude set aside ${setAside.length}): no email sent`;
      return;
    }
    const digest = buildDigest({
      listName: wl.name, rows, companies: await companyNames(db, rows), stories, activity: await listActivity(db, watchlistId, log), appUrl: ctx.env.APP_URL,
    });
    await sendMail(ctx, to, digest);
    status = `Sent to ${to.length} recipient${to.length === 1 ? "" : "s"}`;
    await db.from("watchlists").update({ last_email_at: new Date().toISOString() }).eq("id", watchlistId);
    log.info("email", `Digest for "${wl.name}" sent: ${shown.length} stor${shown.length === 1 ? "y" : "ies"}`, { to, subject: digest.subject });
  } catch (err) {
    status = `Failed: ${(err as Error)?.message ?? String(err)}`.slice(0, 300);
    log.error("email", "Could not send the watchlist digest", errorDetails(err));
  } finally {
    if (status) await db.from("runs").update({ email_status: status }).eq("id", runId);
    await log.flush();
  }
}

// ---------------------------------------------------------------- briefs
const BRIEF_DEFAULT_DAYS = 7;
const BRIEF_MAX_DAYS = 31;

/**
 * For cron calls: the active list whose brief slot has passed and hasn't been tried since (the one waiting
 * longest first). Marks it as tried, so a failing send is not retried every 5 minutes.
 */
async function dueBrief(db: SupabaseClient): Promise<{ id: number; name: string } | null> {
  const { data: lists, error } = await db.from("watchlists")
    .select("id, name, brief_weekdays, brief_time, brief_timezone, brief_last_try_at").eq("enabled", true).eq("brief_enabled", true);
  if (error) return null; // e.g. database without migration 20261214000001: no briefs
  const now = new Date();
  const due = (lists ?? []).filter((l) => scheduleDue({
    schedule_mode: "daily", interval_minutes: 1440, daily_times: [l.brief_time], timezone: l.brief_timezone, weekdays: l.brief_weekdays,
  }, l.brief_last_try_at ? new Date(l.brief_last_try_at) : null, now))
    .sort((a, b) => (a.brief_last_try_at ?? "").localeCompare(b.brief_last_try_at ?? ""));
  if (!due.length) return null;
  await db.from("watchlists").update({ brief_last_try_at: now.toISOString() }).eq("id", due[0].id);
  return { id: due[0].id, name: due[0].name };
}

/**
 * Write a list's brief and email it to the brief's recipients. The period runs from the last brief sent
 * (at most 31 days back) or the last 7 days. Never throws: the outcome goes to brief_status and the Logs tab.
 */
async function sendBrief(
  db: SupabaseClient, ctx: Ctx, log: Logger, watchlistId: number,
  opts: { test: boolean; by: string; startedAt: number },
): Promise<{ sent?: boolean; to?: string[]; stories?: number; deals?: number; ai?: boolean; ai_error?: string; period?: string; error?: string; status?: number }> {
  let status = "";
  let listName = "";
  try {
    const { data: wl, error } = await db.from("watchlists")
      .select("name, brief_to, brief_timezone, brief_last_sent_at").eq("id", watchlistId).maybeSingle();
    if (error) {
      return { error: error.code === "42703" ? "Briefs need the latest database update (migration 20261214000001). Ask an admin to run it." : error.message, status: 500 };
    }
    if (!wl) return { error: "That watchlist no longer exists. Reload the page.", status: 404 };
    listName = wl.name;
    const to: string[] = wl.brief_to ?? [];
    if (!to.length) {
      status = "Not sent: no recipients";
      return { error: `Add at least one brief recipient to "${wl.name}" and save first.`, status: 400 };
    }
    ctx = { ...ctx, env: await mailEnv(db, ctx.env) };
    if (!emailConfig(ctx.env).configured) {
      status = "Not sent: email isn't set up (Settings > Email)";
      return { error: NOT_SET_UP, status: 400 };
    }

    const now = new Date();
    const last = wl.brief_last_sent_at ? new Date(wl.brief_last_sent_at) : null;
    const earliest = new Date(now.getTime() - BRIEF_MAX_DAYS * 86_400_000);
    const since = !opts.test && last && last > earliest ? last : new Date(now.getTime() - BRIEF_DEFAULT_DAYS * 86_400_000);
    const period = periodLabel(since, now, wl.brief_timezone);
    const rows = await listStories(db, watchlistId, since, 1000);
    const stories = await storyInfo(db, rows);
    const companies = await companyNames(db, rows);
    const { input, entries } = briefInput({
      listName: wl.name, periodLabel: period, rows, companies, stories, activity: await listActivity(db, watchlistId, log),
    });
    // Leave time to send the email before the function's time limit.
    const timeoutMs = Math.max(5_000, Math.min(110_000, opts.startedAt + TIME_LIMIT_MS - RESERVE_MS - Date.now()));
    const ai = await writeBrief(claudeClassifier(), input, timeoutMs);
    if (ai.error) log.warn("brief", `Claude couldn't write the brief for "${wl.name}"; sending it without the written summary: ${ai.error}`);
    const mail = buildBriefEmail({ input, entries, companies, brief: ai.brief, aiError: ai.error, appUrl: ctx.env.APP_URL });
    if (opts.test) mail.subject = `[Test] ${mail.subject}`;
    await sendMail(ctx, to, mail);

    const c = input.counts;
    status = `${opts.test ? "Test sent" : "Sent"} to ${to.length} recipient${to.length === 1 ? "" : "s"}: ` +
      `${c.stories} stor${c.stories === 1 ? "y" : "ies"}, ${c.deals} deal${c.deals === 1 ? "" : "s"}${ai.brief ? "" : " (without Claude's summary)"}`;
    if (!opts.test) await db.from("watchlists").update({ brief_last_sent_at: now.toISOString() }).eq("id", watchlistId);
    log.info("brief", `${opts.test ? "Test brief" : "Brief"} for "${wl.name}" (${period}) sent by ${opts.by}`,
      { to, stories: c.stories, deals: c.deals, set_aside: c.setAside, ai: Boolean(ai.brief), model: ai.model, subject: mail.subject });
    return { sent: true, to, stories: c.stories, deals: c.deals, ai: Boolean(ai.brief), ai_error: ai.error, period };
  } catch (err) {
    const message = (err as Error)?.message ?? String(err);
    status = `Failed: ${message}`.slice(0, 300);
    log.error("brief", `Brief${listName ? ` for "${listName}"` : ""} failed`, errorDetails(err));
    return { error: message, status: 502 };
  } finally {
    if (status && !opts.test) await db.from("watchlists").update({ brief_status: status }).eq("id", watchlistId);
    await log.flush();
  }
}

/** Scheduled calls carry x-cron-secret: generated in Vault by the database (or the older CRON_SECRET env). */
async function checkCronSecret(db: SupabaseClient, presented: string): Promise<boolean> {
  if (!presented) return false;
  if (CRON_SECRET && safeEqual(presented, CRON_SECRET)) return true;
  const { data, error } = await db.rpc("check_cron_secret", { p_secret: presented });
  if (error) throw new Error(`Could not verify the scheduler secret: ${error.message}`);
  return data === true;
}

function logSink(db: SupabaseClient) {
  return async (entries: LogEntry[]) => {
    const { error } = await db.from("logs").insert(entries);
    if (error) throw new Error(error.message);
  };
}

async function handle(req: Request): Promise<Response> {
  const startedAt = Date.now();
  const body = await req.json().catch(() => ({}));
  const db = createClient(SUPABASE_URL, secretKey(), { auth: { persistSession: false, autoRefreshToken: false } });
  const log = new Logger(null, logSink(db));
  const presented = req.headers.get("x-cron-secret") ?? "";
  const isCron = await checkCronSecret(db, presented);
  const action = body.action ?? "run";

  // Calls from the "mcp" function (Claude), authenticated with the project's secret key.
  const internal = req.headers.get("x-forecaster-internal") ?? "";
  if (internal) {
    if (!safeEqual(internal, secretKey())) return json({ error: "Invalid internal key" }, 401);
    if (action !== "claude_run") return json({ error: `Unknown internal action "${action}"` }, 400);
    return await claudeRun(db, log, body);
  }

  // A request that sends x-cron-secret but doesn't match: the Vault secret was changed or replaced.
  if (presented && !isCron) {
    log.error("auth", "Scheduled call rejected: x-cron-secret does not match the soclistening_cron_secret Vault secret.");
    await log.flush();
    return json({ error: "Invalid cron secret" }, 401);
  }

  let userEmail: string | undefined;
  if (!isCron) {
    const bearer = readBearer(req.headers.get("Authorization"));
    if (bearer.kind === "missing") return json({ error: "Sign in required" }, 401);
    if (bearer.kind === "not-a-user-token") {
      // e.g. the publishable key, which supabase-js sends when it has no session: the sign-in never made it in.
      console.warn(JSON.stringify({ level: "warn", source: "auth", message: "Request carried no user token", token_prefix: bearer.prefix }));
      return json({ error: "The request didn't include your sign-in. Reload the page and try again." }, 401);
    }
    const { data: auth, error: authError } = await db.auth.getUser(bearer.token);
    if (!auth.user) {
      console.warn(JSON.stringify({ level: "warn", source: "auth", message: "Rejected request with an invalid or expired token", error: authError?.message }));
      return json({ error: "Your session has expired. Sign in again.", reason: authError?.message }, 401);
    }
    userEmail = auth.user.email;
    const { data: member, error: memberError } = await db.from("members").select("user_id").eq("user_id", auth.user.id).maybeSingle();
    if (memberError) throw new Error(`Could not check membership: ${memberError.message}`);
    if (!member) {
      log.warn("auth", `Request from non-member ${userEmail} refused`, { action });
      await log.flush();
      return json({ error: "Your account has not been given access yet" }, 403);
    }
  }

  const env = Deno.env.toObject();
  const ctx: Ctx = { fetch, env, userAgent: env.SOCLISTEN_USER_AGENT || "REstackForecaster/1.0 (keyword monitor)" };
  if (action === "sources") return json(catalogue(env));
  if (action === "email_status") return json(emailConfig(await mailEnv(db, env)));
  if (action === "ai_status") return await aiStatus(db);
  if (action === "organize" && !isCron) return await organize(db, log, body, userEmail);
  if (action === "test_email" && !isCron) return await sendListEmail(db, ctx, log, body, userEmail, true);
  if (action === "send_email" && !isCron) return await sendListEmail(db, ctx, log, body, userEmail, false);
  if (action === "send_brief" && !isCron) {
    if (!Number.isInteger(body.watchlist_id)) return json({ error: "Choose a watchlist first." }, 400);
    const r = await sendBrief(db, ctx, log, body.watchlist_id, { test: body.test === true, by: userEmail ?? "a member", startedAt });
    return json(r, r.error ? (r.status ?? 400) : 200);
  }
  if (action !== "run") return json({ error: `Unknown action "${action}"` }, 400);

  let job: { watchlistId: number | null; name: string } | null = null;
  if (isCron) {
    // A brief that is due goes first; one thing per tick, so collection waits for the next tick (5 minutes).
    const brief = await dueBrief(db);
    if (brief) {
      await db.from("app_settings").update({ last_cron_at: new Date().toISOString() }).eq("id", 1); // scheduler checked in
      EdgeRuntime.waitUntil(sendBrief(db, ctx, log, brief.id, { test: false, by: "the schedule", startedAt }));
      return json({ brief: brief.name }, 202);
    }
    job = await dueJob(db);
    if (!job) {
      log.debug("cron", "Scheduled check: no run due");
      return json({ skipped: "not due" });
    }
  }

  await markStaleRuns(db, log);

  const keywordId = Number.isInteger(body.keyword_id) ? body.keyword_id : null;
  const watchlistId = isCron ? job!.watchlistId : Number.isInteger(body.watchlist_id) ? body.watchlist_id : null;
  let watchlistName = "";
  if (watchlistId) {
    const { data: wl } = await db.from("watchlists").select("name").eq("id", watchlistId).maybeSingle();
    if (!wl) return json({ error: "That watchlist no longer exists. Reload the page." }, 404);
    watchlistName = wl.name;
    const companies = await supabaseStore(db).keywords(null, watchlistId);
    if (!companies.length) {
      if (isCron) return json({ skipped: `"${wl.name}" has no active companies` });
      return json({ error: `"${wl.name}" has no active companies to collect.` }, 400);
    }
  }
  const { data: run, error } = await db.from("runs")
    .insert({ trigger: isCron ? "cron" : "manual", keyword_id: keywordId, watchlist_id: watchlistId })
    .select("id").single();
  if (error) {
    await log.flush();
    // 23505: the partial unique index allows only one run in progress.
    if (error.code === "23505") return json({ error: "A collection run is already in progress" }, 409);
    throw new Error(`Could not start a run: ${error.message}`);
  }

  log.withRun(run.id).info("run", `Run requested (${isCron ? "schedule" : `manual, by ${userEmail}`})${watchlistName ? ` for watchlist "${watchlistName}"` : ""}`, {
    keyword_id: keywordId, watchlist_id: watchlistId,
  });
  EdgeRuntime.waitUntil((async () => {
    const classify = claudeClassifier();
    const result = await runCollection(supabaseStore(db), ctx, {
      runId: run.id, keywordId, watchlistId, log, classify, triageMaxStories: TRIAGE_MAX_STORIES,
      ...runBudgets(startedAt, Boolean(classify)),
    });
    if (watchlistId && !keywordId) await emailWatchlist(db, ctx, log.withRun(run.id), run.id, watchlistId, result.rows);
  })());
  return json({ started: true, run_id: run.id }, 202);
}

/** Runs abandoned by a function instance that hit its time limit. */
async function markStaleRuns(db: SupabaseClient, log: Logger) {
  const { data: stale } = await db.from("runs").update({ status: "interrupted", finished_at: new Date().toISOString() })
    .eq("status", "running").lt("started_at", new Date(Date.now() - 15 * 60_000).toISOString()).select("id");
  for (const r of stale ?? []) log.warn("run", "Run marked interrupted: it never finished (time limit reached?)", { interrupted_run: r.id });
}

/** Stories for a list's companies collected since a time, newest first (max 200). */
async function listStories(db: SupabaseClient, watchlistId: number, since: Date, limit = 200): Promise<MentionRow[]> {
  const { data: members } = await db.from("watchlist_companies").select("keyword_id").eq("watchlist_id", watchlistId);
  const ids = (members ?? []).map((m) => m.keyword_id);
  if (!ids.length) return [];
  const { data, error } = await db.from("mentions")
    .select("id, keyword_id, source, source_name, title, url, snippet, author, published_at, sentiment, sentiment_label, dedupe_key, matched, story_id")
    .in("keyword_id", ids).gte("fetched_at", since.toISOString()).order("fetched_at", { ascending: false }).limit(limit);
  if (error) throw new Error(error.message);
  return (data ?? []) as MentionRow[];
}

async function companyNames(db: SupabaseClient, rows: MentionRow[]): Promise<Map<number, string>> {
  const { data: kws } = await db.from("keywords").select("id, term").in("id", [...new Set(rows.map((r) => r.keyword_id)), 0]);
  return new Map((kws ?? []).map((k) => [k.id, k.term]));
}

/** Every name of each company (term, aliases, ticker), for grouping headlines into stories. */
async function groupingNames(db: SupabaseClient, rows: MentionRow[]): Promise<Map<number, string>> {
  const { data, error } = await db.from("keywords").select("id, term, aliases, ticker").in("id", [...new Set(rows.map((r) => r.keyword_id)), 0]);
  if (error) throw new Error(`Could not read company names: ${error.message}`);
  return new Map((data ?? []).map((k) => [k.id, [k.term, ...(k.aliases ?? []), k.ticker ?? ""].join(" ")]));
}

/** The list's companies' activity this week against their usual week; [] if it can't be read (the email still goes). */
async function listActivity(db: SupabaseClient, watchlistId: number, log: Logger): Promise<Activity[]> {
  const { data, error } = await db.rpc("company_activity", { p_watchlist_id: watchlistId });
  if (error) {
    log.warn("email", "Could not read company activity; the digest leaves it out", { error: error.message });
    return [];
  }
  return (data ?? []) as Activity[];
}

/** The stories these rows belong to, with Claude's verdicts, for the digest. */
async function storyInfo(db: SupabaseClient, rows: MentionRow[]): Promise<Map<number, StoryInfo>> {
  const ids = [...new Set(rows.map((r) => r.story_id).filter((id): id is number => typeof id === "number"))];
  const out = new Map<number, StoryInfo>();
  for (let i = 0; i < ids.length; i += 200) {
    const { data, error } = await db.from("stories").select("id, relevant, deal_type, stage, amount, counterparty, summary")
      .in("id", ids.slice(i, i + 200));
    if (error) throw new Error(`Could not read stories: ${error.message}`);
    for (const s of data ?? []) out.set(s.id, s as StoryInfo);
  }
  return out;
}

/**
 * A run asked for through Claude: the connector (requester = the token's owner) or the @claude GitHub
 * Action (requester = the commenter, resolved by the workflow). The requester's email must be in the allowed
 * domain from Settings. Runs the list, then emails the requester the list's stories from the last `days`.
 */
async function claudeRun(db: SupabaseClient, log: Logger, body: Record<string, unknown>): Promise<Response> {
  const startedAt = Date.now();
  const via = body.via === "github" ? "the @claude GitHub Action" : "the Claude connector";
  const { data: settings } = await db.from("app_settings").select("allowed_email_domain").eq("id", 1).maybeSingle();
  const who = checkRequesterEmail(String(body.requester ?? ""), settings?.allowed_email_domain);
  if (!who.ok) {
    log.warn("auth", `Run request through ${via} refused: ${who.reason}`, { requester: body.requester, via });
    await log.flush();
    return json({ error: who.reason }, 403);
  }
  const watchlistId = body.watchlist_id;
  if (!Number.isInteger(watchlistId)) return json({ error: "Name the watchlist to run." }, 400);
  const days = Math.min(30, Math.max(1, Math.round(Number(body.days ?? 1)) || 1));
  const { data: wl } = await db.from("watchlists").select("name").eq("id", watchlistId).maybeSingle();
  if (!wl) return json({ error: "That watchlist no longer exists." }, 404);
  if (!(await supabaseStore(db).keywords(null, watchlistId as number)).length) {
    return json({ error: `"${wl.name}" has no active companies to collect.` }, 400);
  }
  const env = Deno.env.toObject();
  const ctx: Ctx = { fetch, env: await mailEnv(db, env), userAgent: env.SOCLISTEN_USER_AGENT || "REstackForecaster/1.0 (keyword monitor)" };
  if (!emailConfig(ctx.env).configured) return json({ error: NOT_SET_UP }, 400);

  await markStaleRuns(db, log);
  const { data: run, error } = await db.from("runs")
    .insert({ trigger: "claude", watchlist_id: watchlistId, requested_by: who.email }).select("id").single();
  if (error) {
    await log.flush();
    if (error.code === "23505") return json({ error: "A collection run is already in progress. Try again in a few minutes." }, 409);
    throw new Error(`Could not start a run: ${error.message}`);
  }
  const runLog = log.withRun(run.id);
  runLog.info("run", `Run requested by ${who.email} through ${via} for watchlist "${wl.name}"`, { watchlist_id: watchlistId, via });
  EdgeRuntime.waitUntil((async () => {
    let rows: MentionRow[] = [];
    try {
      const classify = claudeClassifier();
      rows = (await runCollection(supabaseStore(db), ctx, {
        runId: run.id, keywordId: null, watchlistId: watchlistId as number, log, classify, triageMaxStories: TRIAGE_MAX_STORIES,
        ...runBudgets(startedAt, Boolean(classify)),
      })).rows;
    } catch (err) {
      runLog.error("run", "Run requested through Claude failed; emailing the stories collected so far", errorDetails(err));
    }
    await emailWatchlist(db, ctx, runLog, run.id, watchlistId as number, rows); // the list's usual recipients, as for any run
    let status: string;
    try {
      const stories = await listStories(db, watchlistId as number, new Date(Date.now() - days * 86_400_000));
      const digest = buildDigest({
        listName: wl.name, rows: stories, companies: await companyNames(db, stories), stories: await storyInfo(db, stories),
        activity: await listActivity(db, watchlistId as number, runLog), appUrl: ctx.env.APP_URL,
      });
      digest.subject = `${digest.subject} · last ${days === 1 ? "24 hours" : `${days} days`}`;
      await sendMail(ctx, [who.email], digest);
      status = `Sent to requester ${who.email}`;
      runLog.info("email", `Digest for "${wl.name}" sent to ${who.email} (requested through ${via}): ${stories.length} stor${stories.length === 1 ? "y" : "ies"}`, { subject: digest.subject });
    } catch (err) {
      status = `Requester email failed: ${(err as Error)?.message ?? String(err)}`.slice(0, 300);
      runLog.error("email", `Could not email the digest to ${who.email}`, errorDetails(err));
    }
    const { data: r } = await db.from("runs").select("email_status").eq("id", run.id).maybeSingle();
    await db.from("runs").update({ email_status: [r?.email_status, status].filter(Boolean).join("; ").slice(0, 500) }).eq("id", run.id);
    await runLog.flush();
  })());
  return json({ started: true, run_id: run.id, watchlist: wl.name, email_to: who.email, days }, 202);
}

/** Is AI sorting set up, and how much is waiting: stories to sort, recent mentions not yet grouped. */
async function aiStatus(db: SupabaseClient): Promise<Response> {
  const weekAgo = new Date(Date.now() - 7 * 86_400_000).toISOString();
  const [pending, ungrouped, failed] = await Promise.all([
    db.from("stories").select("id", { count: "exact", head: true }).eq("triage_status", "pending"),
    db.from("mentions").select("id", { count: "exact", head: true }).is("story_id", null).gte("ts", weekAgo),
    db.from("stories").select("triage_error, triaged_at").eq("triage_status", "failed").order("id", { ascending: false }).limit(1),
  ]);
  return json({
    configured: Boolean(Deno.env.get("ANTHROPIC_API_KEY")),
    model: TRIAGE_MODEL,
    pending: pending.count ?? 0,
    ungrouped_7d: ungrouped.count ?? 0,
    last_error: failed.data?.[0]?.triage_error ?? "",
  });
}

/**
 * Group recent mentions that have no story yet (collected before stories existed, or left over when grouping
 * failed), then sort pending stories with Claude. Runs in the background; progress goes to the Logs tab.
 */
async function organize(db: SupabaseClient, log: Logger, body: Record<string, unknown>, userEmail?: string): Promise<Response> {
  const startedAt = Date.now();
  const days = Math.min(30, Math.max(1, Math.round(Number(body.days ?? 7)) || 7));
  await markStaleRuns(db, log); // a run that died must not block sorting
  const { data: running } = await db.from("runs").select("id").eq("status", "running").limit(1);
  if (running?.length) return json({ error: "A collection run is in progress; it sorts its own stories. Try again when it finishes." }, 409);
  const classify = claudeClassifier();
  const store = supabaseStore(db);
  log.info("stories", `Sorting of the last ${days} day(s) requested by ${userEmail ?? "a member"}`, { days, ai: Boolean(classify) });
  EdgeRuntime.waitUntil((async () => {
    try {
      const since = new Date(Date.now() - days * 86_400_000).toISOString();
      const fresh: MentionRow[] = [];
      for (let from = 0; from < 5000; from += 1000) {
        const { data, error } = await db.from("mentions").select("id, keyword_id, title, ts").is("story_id", null)
          .gte("ts", since).order("id").range(from, from + 999);
        if (error) throw new Error(error.message);
        fresh.push(...(data ?? []).map((m) => ({ id: m.id, keyword_id: m.keyword_id, title: m.title, published_at: m.ts }) as MentionRow));
        if ((data ?? []).length < 1000) break;
      }
      if (fresh.length) await groupStories(store, fresh, await groupingNames(db, fresh), log);
      else log.info("stories", "No ungrouped mentions in that period");
      if (classify) {
        // Nothing else runs in this call, so sorting may use the rest of the time limit.
        const budgetMs = startedAt + TIME_LIMIT_MS - RESERVE_MS - Date.now();
        await triageStories(store as Required<Store>, classify, { budgetMs, maxStories: TRIAGE_MAX_STORIES * 2, log });
      } else {
        log.info("ai", "AI sorting is off: set the ANTHROPIC_API_KEY function secret to have Claude sort stories");
      }
    } catch (err) {
      log.error("stories", `Sorting recent stories failed: ${(err as Error)?.message ?? String(err)}`, errorDetails(err));
    } finally {
      await log.flush();
    }
  })());
  return json({ started: true, days, ai: Boolean(classify) }, 202);
}

const PERIODS: Record<string, { days: number | null; label: string }> = {
  since_last: { days: null, label: "since the last email" },
  "1": { days: 1, label: "in the last 24 hours" },
  "7": { days: 7, label: "in the last 7 days" },
  "30": { days: 30, label: "in the last 30 days" },
};

/**
 * Email the list's recipients a digest of its stories now. period: "since_last" (falls back to 7 days when
 * the list has never emailed), "1", "7" or "30" days. test: prefix the subject with [Test] and don't move
 * the list's "last email" time.
 */
async function sendListEmail(
  db: SupabaseClient, ctx: Ctx, log: Logger, body: Record<string, unknown>, userEmail: string | undefined, test: boolean,
): Promise<Response> {
  const watchlistId = body.watchlist_id;
  if (!Number.isInteger(watchlistId)) return json({ error: "Choose a watchlist first." }, 400);
  const period = PERIODS[String(body.period ?? (test ? "7" : "since_last"))];
  if (!period) return json({ error: "Unknown period" }, 400);
  const { data: wl } = await db.from("watchlists").select("name, email_to, last_email_at").eq("id", watchlistId).maybeSingle();
  if (!wl) return json({ error: "That watchlist no longer exists. Reload the page." }, 404);
  if (!wl.email_to?.length) return json({ error: `Add at least one recipient to "${wl.name}" and save first.` }, 400);
  ctx = { ...ctx, env: await mailEnv(db, ctx.env) };
  if (!emailConfig(ctx.env).configured) return json({ error: NOT_SET_UP }, 400);

  const since = period.days === null && wl.last_email_at
    ? new Date(wl.last_email_at)
    : new Date(Date.now() - (period.days ?? 7) * 86_400_000);
  const label = period.days === null && !wl.last_email_at ? "in the last 7 days (no email sent before)" : period.label;
  const rows = await listStories(db, watchlistId as number, since);
  const stories = await storyInfo(db, rows);
  const { shown, setAside } = digestEntries(rows, stories);
  if (!shown.length && !test) {
    const why = setAside.length ? ` (Claude set aside ${setAside.length} as not about a deal)` : "";
    return json({ error: `No new deal stories for "${wl.name}" ${label}${why}, so nothing was sent.`, empty: true }, 409);
  }
  const digest = buildDigest({
    listName: wl.name, rows, companies: await companyNames(db, rows), stories, activity: await listActivity(db, watchlistId as number, log), appUrl: ctx.env.APP_URL,
  });
  if (test) digest.subject = `[Test] ${digest.subject}`;
  try {
    await sendMail(ctx, wl.email_to, digest);
  } catch (err) {
    log.error("email", `${test ? "Test email" : "Email"} for "${wl.name}" failed`, errorDetails(err));
    await log.flush();
    return json({ error: (err as Error).message }, 502);
  }
  if (!test) await db.from("watchlists").update({ last_email_at: new Date().toISOString() }).eq("id", watchlistId);
  log.info("email", `${test ? "Test email" : "Email"} for "${wl.name}" sent by ${userEmail ?? "a member"}: ${shown.length} stor${shown.length === 1 ? "y" : "ies"} ${label}`,
    { to: wl.email_to, stories: shown.length, set_aside: setAside.length, since: since.toISOString(), subject: digest.subject });
  await log.flush();
  return json({ sent: true, to: wl.email_to, stories: shown.length, set_aside: setAside.length, period: label });
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS });
  if (req.method !== "POST") return json({ error: "Method not allowed" }, 405);
  try {
    return await handle(req);
  } catch (err) {
    // Unexpected failures: full detail in the function logs, a readable message for the dashboard.
    console.error(JSON.stringify({ level: "error", source: "function", message: "Unhandled error", ...errorDetails(err), stack: (err as Error)?.stack }));
    return json({ error: `Server error: ${(err as Error)?.message ?? String(err)}` }, 500);
  }
});
