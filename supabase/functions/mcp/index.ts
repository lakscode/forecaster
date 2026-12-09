// Edge Function "mcp": REstack Forecaster as a Claude connector (MCP over streamable HTTP, JSON responses).
//   POST /functions/v1/mcp   Authorization: Bearer fc_…  (a token from Settings > Connect Claude)
// Read-only. Deployed with --no-verify-jwt: the gateway can't check Forecaster tokens; we do it here.
import { createClient, type SupabaseClient } from "npm:@supabase/supabase-js@2";
import { BY_KEY } from "../_shared/collectors.ts";
import { type DataSource, handleMcp, type Story } from "../_shared/mcp.ts";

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
  "Access-Control-Allow-Headers": "authorization, content-type, mcp-protocol-version, mcp-session-id",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};
const json = (body: unknown, status = 200, extra: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers: { ...CORS, "Content-Type": "application/json", ...extra } });

function must<T>(r: { data: T; error: { message: string } | null }): T {
  if (r.error) throw new Error(r.error.message);
  return r.data;
}

function dataSource(db: SupabaseClient): DataSource {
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
      const rows = must(await db.from("keywords").select("id, term, category, ticker, region, enabled, watchlist_companies(watchlist_id)")
        .eq("kind", "company").order("term")) as Array<Record<string, any>>;
      return rows.map((c) => ({
        id: c.id, term: c.term, category: c.category, ticker: c.ticker, region: c.region, enabled: c.enabled,
        lists: (c.watchlist_companies ?? []).map((w: { watchlist_id: number }) => w.watchlist_id),
      }));
    },
    async keywords() {
      return must(await db.from("keywords").select("term, enabled, exclude").eq("kind", "topic").order("term"));
    },
    async watchlistStats(watchlistId, days) {
      return must(await db.rpc("watchlist_stats", { p_days: days, p_watchlist_id: watchlistId })) ?? [];
    },
    async mentions(f, limit) {
      const { matched, ...filter } = f;
      let q = db.rpc("filtered_mentions", { f: filter })
        .select("title, url, source, source_name, published_at, fetched_at, sentiment_label, matched, snippet, starred, keywords(term)");
      if (matched) q = q.contains("matched", [matched]);
      const rows = must(await q.order("ts", { ascending: false }).limit(limit)) as Array<Record<string, any>>;
      return rows.map((m): Story => ({
        title: m.title, url: m.url, company: m.keywords?.term ?? "", source: BY_KEY.get(m.source)?.label ?? m.source,
        outlet: m.source_name, published_at: m.published_at, collected_at: m.fetched_at, sentiment: m.sentiment_label,
        keywords: m.matched ?? [], snippet: m.snippet, starred: m.starred,
      }));
    },
    async runs(limit) {
      const rows = must(await db.from("runs")
        .select("id, started_at, finished_at, status, trigger, new_mentions, email_status, watchlists(name)")
        .order("id", { ascending: false }).limit(limit)) as Array<Record<string, any>>;
      return rows.map(({ watchlists, ...r }) => ({ ...r, watchlist: watchlists?.name ?? null }));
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
    let body: unknown;
    try {
      body = await req.json();
    } catch {
      return json({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } }, 400);
    }
    const reply = await handleMcp(body, dataSource(db));
    return reply === null ? new Response(null, { status: 202, headers: CORS }) : json(reply);
  } catch (err) {
    console.error(JSON.stringify({ level: "error", source: "mcp", message: (err as Error)?.message, stack: (err as Error)?.stack }));
    return json({ jsonrpc: "2.0", id: null, error: { code: -32603, message: `Server error: ${(err as Error)?.message}` } }, 500);
  }
});
