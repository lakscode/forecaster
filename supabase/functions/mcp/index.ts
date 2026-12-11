// Edge Function "mcp": REstack Forecaster as a Claude connector (MCP over streamable HTTP, JSON responses).
//   POST /functions/v1/mcp   Authorization: Bearer fc_…  (a token from Settings > Connect Claude)
// Read-only tools, plus run_watchlist_and_email, which the "collect" function carries out after checking the
// requester's email domain. The requester is the token's owner (personal token) or, for an admin's GitHub
// Action token, the address in X-Forecaster-Requester, set by the workflow from the commenter's GitHub email.
// Deployed with --no-verify-jwt: the gateway can't check Forecaster tokens; we do it here.
import { createClient, type SupabaseClient } from "npm:@supabase/supabase-js@2";
import { BY_KEY } from "../_shared/collectors.ts";
import { dealLine } from "../_shared/email.ts";
import { type DataSource, handleMcp, type Story, ToolError } from "../_shared/mcp.ts";

const SUPABASE_URL = Deno.env.get("SUPABASE_URL")!;

function secretKey(): string {
  const raw = Deno.env.get("SUPABASE_SECRET_KEYS");
  if (raw) {
    try {
      const keys = JSON.parse(raw) as Record<string, string>;
      const key = keys.default ?? Object.values(keys)[0];
      if (key) return key;
    } catch { /* fall through */ }
  }
  const legacy = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
  if (!legacy) throw new Error("No secret key available (SUPABASE_SECRET_KEYS / SUPABASE_SERVICE_ROLE_KEY)");
  return legacy;
}

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, content-type, mcp-protocol-version, mcp-session-id, x-forecaster-requester",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};
const json = (body: unknown, status = 200, extra: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers: { ...CORS, "Content-Type": "application/json", ...extra } });

function must<T>(r: { data: T; error: { message: string } | null }): T {
  if (r.error) throw new Error(r.error.message);
  return r.data;
}

/** Who a run request is for, and how it came in. requester is null when a GitHub token didn't name anyone. */
interface Caller { requester: string | null; via: "connector" | "github" }

function dataSource(db: SupabaseClient, caller: Caller): DataSource {
  return {
    async watchlists() {
      const rows = must(await db.from("watchlists")
        .select("id, name, description, enabled, schedule_mode, interval_minutes, daily_times, timezone, email_to, last_email_at, watchlist_companies(count)")
        .order("name")) as Array<Record<string, any>>;
      return rows.map((l) => ({
        id: l.id, name: l.name, description: l.description, enabled: l.enabled,
        companies: l.watchlist_companies?.[0]?.count ?? 0,
        schedule: l.schedule_mode === "off" ? "off"
          : l.schedule_mode === "interval" ? `every ${l.interval_minutes} minutes`
          : `daily at ${(l.daily_times ?? []).join(", ")} (${l.timezone})`,
        recipients: (l.email_to ?? []).length, last_email_at: l.last_email_at,
      }));
    },
    async companies() {
      const rows = must(await db.from("keywords").select("id, term, aliases, category, ticker, region, enabled, watchlist_companies(watchlist_id)")
        .eq("kind", "company").order("term")) as Array<Record<string, any>>;
      return rows.map((c) => ({
        id: c.id, term: c.term, aliases: c.aliases ?? [], category: c.category, ticker: c.ticker, region: c.region, enabled: c.enabled,
        lists: (c.watchlist_companies ?? []).map((w: { watchlist_id: number }) => w.watchlist_id),
      }));
    },
    async keywords() {
      return must(await db.from("keywords").select("term, enabled, exclude").eq("kind", "topic").order("term"));
    },
    async watchlistStats(watchlistId, days) {
      return must(await db.rpc("watchlist_stats", { p_days: days, p_watchlist_id: watchlistId })) ?? [];
    },
    async activity(watchlistId) {
      return must(await db.rpc("company_activity", { p_watchlist_id: watchlistId })) ?? [];
    },
    async mentions(f, limit) {
      const { matched, ...filter } = f;
      // Same RPC and order as the dashboard's grouped story list: one row per story.
      let q = db.rpc("story_mentions", { f: filter }, { count: "exact" })
        .select("title, url, source, source_name, published_at, fetched_at, sentiment_label, matched, snippet, starred, keywords(term), " +
          "stories(relevant, deal_type, stage, amount, counterparty, summary, source_count)");
      if (matched) q = q.contains("matched", [matched]);
      const { data, error, count } = await q.order("ts", { ascending: false }).order("id", { ascending: false }).limit(limit);
      if (error) throw new Error(error.message);
      const rows = (data ?? []) as Array<Record<string, any>>;
      const stories = rows.map((m): Story => ({
        title: m.title, url: m.url, company: m.keywords?.term ?? "", source: BY_KEY.get(m.source)?.label ?? m.source,
        outlet: m.source_name, published_at: m.published_at, collected_at: m.fetched_at, sentiment: m.sentiment_label,
        keywords: m.matched ?? [], snippet: m.snippet, starred: m.starred,
        ...(m.stories ? {
          outlets_reporting: m.stories.source_count,
          ...(m.stories.relevant === null ? {} : { deal: m.stories.relevant ? dealLine(m.stories) : "not a deal", ai_summary: m.stories.summary }),
        } : {}),
      }));
      return { stories, total: count ?? stories.length };
    },
    async storyStats(f) {
      const s = must(await db.rpc("mention_stats", { f })) as Record<string, any>;
      const label = (rows: Array<{ source: string; n: number }>) =>
        (rows ?? []).map((r) => ({ channel: BY_KEY.get(r.source)?.label ?? r.source, n: r.n }));
      return { ...s, by_source: label(s.by_source), by_keyword: (s.by_keyword ?? []).map((r: any) => ({ company: r.keyword, n: r.n })) };
    },
    async runs(limit) {
      const rows = must(await db.from("runs")
        .select("id, started_at, finished_at, status, trigger, new_mentions, email_status, watchlists(name)")
        .order("id", { ascending: false }).limit(limit)) as Array<Record<string, any>>;
      return rows.map(({ watchlists, ...r }) => ({ ...r, watchlist: watchlists?.name ?? null }));
    },
    async defaultWatchlist() {
      // The asker's own default (Watchlist tab ★), then the team default (Settings > Connect Claude).
      // GitHub requesters have one only if their email belongs to a member.
      if (caller.requester) {
        const { data: m, error } = await db.from("members").select("default_watchlist").eq("email", caller.requester.toLowerCase()).maybeSingle();
        if (error && error.code !== "42703") throw new Error(error.message); // 42703: migration 0015 not applied yet
        const own = m?.default_watchlist as string | null | undefined;
        if (own === "all") return { id: "all" as const, source: "yours" as const };
        if (own && /^\d+$/.test(own)) return { id: Number(own), source: "yours" as const };
      }
      const { data: s, error } = await db.from("app_settings").select("default_watchlist_id").eq("id", 1).maybeSingle();
      if (error && error.code !== "42703") throw new Error(error.message);
      return s?.default_watchlist_id ? { id: Number(s.default_watchlist_id), source: "team" as const } : { id: null, source: "none" as const };
    },
    async requestRun(watchlistId, days) {
      if (!caller.requester) {
        throw new ToolError("This GitHub token didn't say who is asking, so no run was started. The workflow must send " +
          "the commenter's email in the X-Forecaster-Requester header (see the README).");
      }
      const res = await fetch(`${SUPABASE_URL}/functions/v1/collect`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "x-forecaster-internal": secretKey() },
        body: JSON.stringify({ action: "claude_run", watchlist_id: watchlistId, days, requester: caller.requester, via: caller.via }),
      });
      const out = await res.json().catch(() => ({})) as Record<string, any>;
      if (res.status === 202) return { run_id: out.run_id, email_to: out.email_to };
      if (res.status >= 500) throw new Error(`The collector failed (${res.status}): ${out.error ?? "no details"}`);
      throw new ToolError(out.error ?? `The run wasn't started (HTTP ${res.status}).`);
    },
  };
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS });
  if (req.method !== "POST") {
    // Stateless server: no SSE stream (GET) and no sessions to end (DELETE).
    return json({ error: "Use POST with JSON-RPC" }, 405, { Allow: "POST, OPTIONS" });
  }
  try {
    const db = createClient(SUPABASE_URL, secretKey(), { auth: { persistSession: false, autoRefreshToken: false } });
    const token = /^Bearer\s+(fc_[0-9a-f]{48})$/i.exec(req.headers.get("Authorization") ?? "")?.[1];
    const user = token ? must(await db.rpc("api_token_user", { p_token: token })) : null;
    if (!user) {
      return json({ error: "A valid REstack Forecaster token is required. Create one in Settings > Connect Claude." }, 401,
        { "WWW-Authenticate": 'Bearer realm="REstack Forecaster"' });
    }
    const caller: Caller = user.kind === "github"
      ? { requester: (req.headers.get("x-forecaster-requester") ?? "").trim() || null, via: "github" }
      : { requester: user.email, via: "connector" };
    let body: unknown;
    try {
      body = await req.json();
    } catch {
      return json({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } }, 400);
    }
    const reply = await handleMcp(body, dataSource(db, caller));
    return reply === null ? new Response(null, { status: 202, headers: CORS }) : json(reply);
  } catch (err) {
    console.error(JSON.stringify({ level: "error", source: "mcp", message: (err as Error)?.message, stack: (err as Error)?.stack }));
    return json({ jsonrpc: "2.0", id: null, error: { code: -32603, message: `Server error: ${(err as Error)?.message}` } }, 500);
  }
});
