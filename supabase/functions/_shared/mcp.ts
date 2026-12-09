// MCP (Model Context Protocol) server for Claude: JSON-RPC over HTTP POST ("streamable HTTP", stateless,
// JSON responses). Read-only tools over Forecaster data. Storage is behind DataSource so this is testable.

export const SERVER_INFO = { name: "restack-forecaster", title: "REstack Forecaster", version: "1.0.0" };
const PROTOCOL_VERSIONS = ["2025-06-18", "2025-03-26", "2024-11-05"];

export interface Watchlist {
  id: number; name: string; description: string; enabled: boolean; companies: number;
  schedule: string; recipients: number; last_email_at: string | null;
}
export interface Company { id: number; term: string; category: string; ticker: string; region: string; enabled: boolean; lists: number[] }
export interface MentionFilter {
  q?: string; watchlist_id?: number; keyword_id?: number; days?: number; sentiment?: string; source?: string; matched?: string;
}
export interface Story {
  title: string; url: string; company: string; source: string; outlet: string; published_at: string | null;
  collected_at: string; sentiment: string; keywords: string[]; snippet: string; starred: boolean;
}
export interface DataSource {
  watchlists(): Promise<Watchlist[]>;
  companies(): Promise<Company[]>;
  keywords(): Promise<Array<{ term: string; enabled: boolean; exclude: string }>>;
  watchlistStats(watchlistId: number | null, days: number): Promise<Array<Record<string, unknown>>>;
  mentions(f: MentionFilter, limit: number): Promise<Story[]>;
  runs(limit: number): Promise<Array<Record<string, unknown>>>;
}

class ToolError extends Error {}

type Args = Record<string, unknown>;
const str = (a: Args, k: string) => (typeof a[k] === "string" && (a[k] as string).trim() ? (a[k] as string).trim() : undefined);
const int = (a: Args, k: string, def: number, min: number, max: number) => {
  const n = a[k] === undefined ? def : Number(a[k]);
  if (!Number.isFinite(n)) throw new ToolError(`"${k}" must be a number`);
  return Math.min(max, Math.max(min, Math.round(n)));
};

async function findList(ds: DataSource, ref: string | undefined): Promise<Watchlist | null> {
  if (!ref) return null;
  const lists = await ds.watchlists();
  const r = ref.toLowerCase();
  const hit = lists.find((l) => String(l.id) === ref) ?? lists.find((l) => l.name.toLowerCase() === r);
  if (hit) return hit;
  const partial = lists.filter((l) => l.name.toLowerCase().includes(r));
  if (partial.length === 1) return partial[0];
  throw new ToolError(partial.length
    ? `"${ref}" matches several watchlists: ${partial.map((l) => l.name).join("; ")}. Use the exact name.`
    : `No watchlist called "${ref}". Watchlists: ${lists.map((l) => l.name).join("; ") || "none"}.`);
}

async function findCompany(ds: DataSource, ref: string | undefined): Promise<Company | null> {
  if (!ref) return null;
  const all = await ds.companies();
  const r = ref.toLowerCase();
  const hit = all.find((c) => c.term.toLowerCase() === r || c.ticker.toLowerCase() === r);
  if (hit) return hit;
  const partial = all.filter((c) => c.term.toLowerCase().includes(r));
  if (partial.length === 1) return partial[0];
  throw new ToolError(partial.length
    ? `"${ref}" matches several companies: ${partial.slice(0, 10).map((c) => c.term).join("; ")}. Use the exact name.`
    : `No tracked company called "${ref}". Use list_companies to see them.`);
}

const listArg = { type: "string", description: "Watchlist name (or id). Omit for all companies." };
const daysArg = (def: number) => ({ type: "integer", minimum: 1, maximum: 365, default: def, description: "How many days back" });

export const TOOLS = [
  {
    name: "list_watchlists",
    title: "List watchlists",
    description: "All watchlists with their company count, whether they are active, their schedule and email recipients count.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
  },
  {
    name: "watchlist_overview",
    title: "Watchlist overview",
    description: "Per-company figures for a watchlist over a period: stories, change vs the previous period, " +
      "positive/negative counts, top matched keywords, busiest channel and last story. Sorted by stories.",
    inputSchema: {
      type: "object",
      properties: {
        watchlist: listArg, days: daysArg(30),
        limit: { type: "integer", minimum: 1, maximum: 200, default: 25, description: "Max companies to return" },
      },
      additionalProperties: false,
    },
  },
  {
    name: "search_stories",
    title: "Search stories",
    description: "Collected stories (news, social posts, press releases) that name a tracked company with one of the " +
      "keywords, newest first. Filter by watchlist, company, matched keyword, words in the headline/snippet, period, sentiment.",
    inputSchema: {
      type: "object",
      properties: {
        watchlist: listArg,
        company: { type: "string", description: "Company name or ticker" },
        keyword: { type: "string", description: "Only stories that matched this keyword, e.g. acquisition" },
        query: { type: "string", description: "Words to find in the headline, snippet, author or outlet" },
        days: daysArg(7),
        sentiment: { type: "string", enum: ["positive", "neutral", "negative"] },
        limit: { type: "integer", minimum: 1, maximum: 50, default: 20 },
      },
      additionalProperties: false,
    },
  },
  {
    name: "list_companies",
    title: "List companies",
    description: "Tracked companies (name, category, ticker, region, active), optionally only those on one watchlist.",
    inputSchema: { type: "object", properties: { watchlist: listArg }, additionalProperties: false },
  },
  {
    name: "list_keywords",
    title: "List keywords",
    description: "The keywords a story must contain (together with a company name) to be collected.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
  },
  {
    name: "recent_runs",
    title: "Recent collection runs",
    description: "The latest collection runs: when, which watchlist, status, new stories, email outcome.",
    inputSchema: {
      type: "object",
      properties: { limit: { type: "integer", minimum: 1, maximum: 20, default: 5 } },
      additionalProperties: false,
    },
  },
].map((t) => ({ ...t, annotations: { readOnlyHint: true, openWorldHint: false } }));

export async function callTool(ds: DataSource, name: string, args: Args = {}): Promise<unknown> {
  switch (name) {
    case "list_watchlists":
      return { watchlists: await ds.watchlists() };
    case "watchlist_overview": {
      const list = await findList(ds, str(args, "watchlist"));
      const days = int(args, "days", 30, 1, 365), limit = int(args, "limit", 25, 1, 200);
      const rows = await ds.watchlistStats(list?.id ?? null, days);
      return {
        watchlist: list?.name ?? "All companies", days, companies_total: rows.length,
        stories_total: rows.reduce((a, r) => a + Number(r.mentions ?? 0), 0),
        companies: rows.slice(0, limit).map((r) => ({
          company: r.term, ticker: r.ticker, category: r.category, region: r.region, active: r.enabled,
          stories: r.mentions, previous_period: r.previous, positive: r.positive, negative: r.negative,
          top_keywords: r.keywords, busiest_channel: r.top_source, last_story_at: r.last_mention_at,
        })),
      };
    }
    case "search_stories": {
      const list = await findList(ds, str(args, "watchlist"));
      const company = await findCompany(ds, str(args, "company"));
      const sentiment = str(args, "sentiment");
      if (sentiment && !["positive", "neutral", "negative"].includes(sentiment)) throw new ToolError("sentiment must be positive, neutral or negative");
      const f: MentionFilter = {
        days: int(args, "days", 7, 1, 365), q: str(args, "query"), matched: str(args, "keyword")?.toLowerCase(),
        watchlist_id: list?.id, keyword_id: company?.id, sentiment,
      };
      const limit = int(args, "limit", 20, 1, 50);
      const stories = await ds.mentions(f, limit);
      return {
        filters: { watchlist: list?.name, company: company?.term, keyword: f.matched, query: f.q, days: f.days, sentiment },
        count: stories.length, stories,
      };
    }
    case "list_companies": {
      const list = await findList(ds, str(args, "watchlist"));
      const all = await ds.companies();
      const companies = (list ? all.filter((c) => c.lists.includes(list.id)) : all)
        .map(({ term, category, ticker, region, enabled }) => ({ company: term, category, ticker, region, active: enabled }));
      return { watchlist: list?.name ?? "All companies", count: companies.length, companies };
    }
    case "list_keywords":
      return { keywords: await ds.keywords() };
    case "recent_runs":
      return { runs: await ds.runs(int(args, "limit", 5, 1, 20)) };
    default:
      throw new ToolError(`Unknown tool "${name}"`);
  }
}

type Rpc = { jsonrpc?: string; id?: string | number | null; method?: string; params?: Record<string, unknown> };
const ok = (id: Rpc["id"], result: unknown) => ({ jsonrpc: "2.0", id, result });
const fail = (id: Rpc["id"], code: number, message: string) => ({ jsonrpc: "2.0", id: id ?? null, error: { code, message } });

async function handleOne(msg: Rpc, ds: DataSource): Promise<unknown | null> {
  if (!msg || typeof msg !== "object" || typeof msg.method !== "string") return fail(msg?.id, -32600, "Invalid request");
  const isNotification = msg.id === undefined;
  switch (msg.method) {
    case "initialize": {
      const asked = String(msg.params?.protocolVersion ?? "");
      return ok(msg.id, {
        protocolVersion: PROTOCOL_VERSIONS.includes(asked) ? asked : PROTOCOL_VERSIONS[0],
        capabilities: { tools: { listChanged: false } },
        serverInfo: SERVER_INFO,
        instructions: "REstack Forecaster tracks stories that name watchlist companies together with deal keywords " +
          "(acquisition, merger, funding…). Start with list_watchlists, then watchlist_overview or search_stories. " +
          "Always give story links (url) when citing stories.",
      });
    }
    case "ping":
      return isNotification ? null : ok(msg.id, {});
    case "tools/list":
      return ok(msg.id, { tools: TOOLS });
    case "tools/call": {
      const name = String(msg.params?.name ?? "");
      if (!TOOLS.some((t) => t.name === name)) return fail(msg.id, -32602, `Unknown tool "${name}"`);
      try {
        const data = await callTool(ds, name, (msg.params?.arguments ?? {}) as Args);
        return ok(msg.id, { content: [{ type: "text", text: JSON.stringify(data, null, 1) }], structuredContent: data, isError: false });
      } catch (err) {
        if (err instanceof ToolError) return ok(msg.id, { content: [{ type: "text", text: err.message }], isError: true });
        throw err;
      }
    }
    default:
      if (isNotification) return null; // notifications/initialized, notifications/cancelled, …
      return fail(msg.id, -32601, `Method not found: ${msg.method}`);
  }
}

/** One JSON-RPC message or a batch. Returns null when nothing needs a reply (notifications only). */
export async function handleMcp(body: unknown, ds: DataSource): Promise<unknown | null> {
  if (Array.isArray(body)) {
    const out = (await Promise.all(body.map((m) => handleOne(m as Rpc, ds)))).filter((r) => r !== null);
    return out.length ? out : null;
  }
  return handleOne(body as Rpc, ds);
}
