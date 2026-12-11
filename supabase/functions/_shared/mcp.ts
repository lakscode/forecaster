// MCP (Model Context Protocol) server for Claude: JSON-RPC over HTTP POST ("streamable HTTP", stateless,
// JSON responses). Read-only tools over Forecaster data, plus one that runs a watchlist and emails the
// requester (who must be in the allowed email domain; checked by the server, not here). Storage is behind
// DataSource so this is testable.

export const SERVER_INFO = { name: "restack-forecaster", title: "REstack Forecaster", version: "1.0.0" };
const PROTOCOL_VERSIONS = ["2025-06-18", "2025-03-26", "2024-11-05"];

export interface Watchlist {
  id: number; name: string; description: string; enabled: boolean; companies: number;
  schedule: string; recipients: number; last_email_at: string | null; is_default?: boolean;
}
export interface Company {
  id: number; term: string; category: string; ticker: string; region: string; enabled: boolean; lists: number[];
  /** Other names the company goes by. */
  aliases?: string[];
}
export interface MentionFilter {
  q?: string; watchlist_id?: number; keyword_id?: number; days?: number; sentiment?: string; source?: string; matched?: string;
  deals_only?: boolean; deal_type?: string;
}
export interface Story {
  title: string; url: string; company: string; source: string; outlet: string; published_at: string | null;
  collected_at: string; sentiment: string; keywords: string[]; snippet: string; starred: boolean;
  /** Claude's sorting, when done: "Acquisition · announced · $2 billion · with X", or "not a deal". */
  deal?: string; ai_summary?: string;
  /** How many outlets reported the same story. */
  outlets_reporting?: number;
}
export interface DataSource {
  /** Ordered by name in the database (as the dashboard orders them). */
  watchlists(): Promise<Watchlist[]>;
  companies(): Promise<Company[]>;
  keywords(): Promise<Array<{ term: string; enabled: boolean; exclude: string }>>;
  watchlistStats(watchlistId: number | null, days: number): Promise<Array<Record<string, unknown>>>;
  /** Each company's stories this week against its usual week (company_activity()). Optional. */
  activity?(watchlistId: number | null): Promise<Array<{ term: string; this_week: number; usual_week: number; score: number; level: string }>>;
  /** Newest first, as the dashboard lists them; total counts every match, not just the page returned. */
  mentions(f: MentionFilter, limit: number): Promise<{ stories: Story[]; total: number }>;
  /** The dashboard's figures (mention_stats) for the same filters. */
  storyStats(f: Omit<MentionFilter, "matched">): Promise<Record<string, unknown>>;
  runs(limit: number): Promise<Array<Record<string, unknown>>>;
  /**
   * The list to use when a prompt names none: the asker's own default, else the team default.
   * A watchlist id, "all" (every company) or null (no default: the first watchlist by name is used).
   */
  defaultWatchlist(): Promise<{ id: number | "all" | null; source: "yours" | "team" | "none" }>;
  /** Start a run of one list and email its stories from the last `days` to the requester. Throws ToolError when refused. */
  requestRun(watchlistId: number, days: number): Promise<{ run_id: number; email_to: string }>;
}

/** A failure to show to Claude as the tool's result (isError), not as a protocol error. */
export class ToolError extends Error {}

type Args = Record<string, unknown>;
const DEAL_TYPE_ARG = {
  type: "string",
  enum: ["acquisition", "merger", "funding", "divestiture", "ipo", "joint_venture", "debt_financing", "property_deal", "other"],
  description: "Only stories Claude sorted as this kind of deal",
};
const str = (a: Args, k: string) => (typeof a[k] === "string" && (a[k] as string).trim() ? (a[k] as string).trim() : undefined);
const int = (a: Args, k: string, def: number, min: number, max: number) => {
  const n = a[k] === undefined ? def : Number(a[k]);
  if (!Number.isFinite(n)) throw new ToolError(`"${k}" must be a number`);
  return Math.min(max, Math.max(min, Math.round(n)));
};

const ALL = ["all", "all companies", "all watchlists", "everything", "*"];

/** A named list, or the default when no name is given. `fromDefault` says which default was used. */
type DefaultKind = "yours" | "team" | "first";
interface ListChoice { list: Watchlist | null; fromDefault: DefaultKind | null }

/**
 * The list a prompt means: the one it names, else the asker's default, else the team default, else the
 * first watchlist by name (what the dashboard opens on when nothing is chosen). A default of "all" means
 * every company.
 */
async function defaultList(ds: DataSource): Promise<ListChoice> {
  const [d, lists] = await Promise.all([ds.defaultWatchlist(), ds.watchlists()]);
  if (d.id === "all") return { list: null, fromDefault: d.source === "none" ? null : d.source };
  const set = typeof d.id === "number" ? lists.find((l) => l.id === d.id) : undefined;
  if (set) return { list: set, fromDefault: d.source === "none" ? null : d.source };
  const first = lists[0]; // watchlists() is in the database's name order, the same order as the dashboard
  return { list: first ?? null, fromDefault: first ? "first" : null };
}
async function chooseList(ds: DataSource, ref: string | undefined): Promise<ListChoice> {
  return ref ? { list: await findList(ds, ref), fromDefault: null } : defaultList(ds);
}
const DEFAULT_LABEL: Record<DefaultKind, string> = {
  yours: "Your default watchlist", team: "The team's default watchlist",
  first: "The first watchlist (no default is set)",
};
const defaultNote = (c: ListChoice) =>
  c.fromDefault ? { used_default: `${DEFAULT_LABEL[c.fromDefault]}; no watchlist was named` } : {};

async function findList(ds: DataSource, ref: string | undefined): Promise<Watchlist | null> {
  if (!ref) return null;
  const r = ref.toLowerCase();
  if (ALL.includes(r)) return null;
  const lists = await ds.watchlists();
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
  const hit = all.find((c) => c.term.toLowerCase() === r || c.ticker.toLowerCase() === r)
    ?? all.find((c) => (c.aliases ?? []).some((a) => a.toLowerCase() === r));
  if (hit) return hit;
  const partial = all.filter((c) => c.term.toLowerCase().includes(r));
  if (partial.length === 1) return partial[0];
  throw new ToolError(partial.length
    ? `"${ref}" matches several companies: ${partial.slice(0, 10).map((c) => c.term).join("; ")}. Use the exact name.`
    : `No tracked company called "${ref}". Use list_companies to see them.`);
}

const listArg = { type: "string", description: 'Watchlist name (or id). Omit to use the default watchlist; "all" for every company.' };
const daysArg = (def: number) => ({ type: "integer", minimum: 1, maximum: 365, default: def, description: "How many days back" });

interface Tool {
  name: string; title: string; description: string;
  inputSchema: Record<string, unknown> & { type: "object" };
  annotations: Record<string, boolean>;
}

const READ_TOOLS: Array<Omit<Tool, "annotations">> = [
  {
    name: "list_watchlists",
    title: "List watchlists",
    description: "All watchlists with their company count, whether they are active, their schedule and email recipients " +
      "count. is_default marks the list used when a prompt doesn't name one.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
  },
  {
    name: "watchlist_overview",
    title: "Watchlist overview",
    description: "Per-company figures for a watchlist over a period: stories, change vs the previous period, " +
      "positive/negative counts, top matched keywords, busiest channel and last story. Sorted by stories. Each company " +
      "also has activity: stories in the last 7 days against its usual week, with a level (spike, up, normal, quiet, " +
      "new); busier_than_usual lists the companies at spike or up.",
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
      "keywords, newest first. The same news from several outlets is one story (outlets_reporting). Each story carries " +
      "Claude's sorting when done: deal (kind, stage, amount, other party, or \"not a deal\") and ai_summary. Filter by " +
      "watchlist, company, matched keyword, words in the headline/snippet, period, sentiment, deal type, or deals only.",
    inputSchema: {
      type: "object",
      properties: {
        watchlist: listArg,
        company: { type: "string", description: "Company name, other name it goes by, or ticker" },
        keyword: { type: "string", description: "Only stories that matched this keyword, e.g. acquisition" },
        query: { type: "string", description: "Words to find in the headline, snippet, author or outlet" },
        days: daysArg(7),
        sentiment: { type: "string", enum: ["positive", "neutral", "negative"] },
        deals_only: { type: "boolean", default: false, description: "Leave out stories Claude sorted as not about a deal" },
        deal_type: DEAL_TYPE_ARG,
        limit: { type: "integer", minimum: 1, maximum: 50, default: 20 },
      },
      additionalProperties: false,
    },
  },
  {
    name: "story_stats",
    title: "Story figures",
    description: "The same figures as the Forecaster dashboard for a set of filters: total stories, unread, per channel, " +
      "per company, per sentiment, top outlets and stories per day. Use it for any count or breakdown instead of " +
      "counting search_stories results, which are only the newest page.",
    inputSchema: {
      type: "object",
      properties: {
        watchlist: listArg,
        company: { type: "string", description: "Company name or ticker" },
        query: { type: "string", description: "Words to find in the headline, snippet, author or outlet" },
        days: daysArg(7),
        sentiment: { type: "string", enum: ["positive", "neutral", "negative"] },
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
];

export const TOOLS: Tool[] = [...READ_TOOLS.map((t) => ({ ...t, annotations: { readOnlyHint: true, openWorldHint: false } })), {
  name: "run_watchlist_and_email",
  title: "Run a watchlist and email me",
  description: "Collect the latest stories for one watchlist now, then email the requester a digest of that list's " +
    "stories (summary, headlines, links). Only people whose email is in the team's allowed domain can use it; the " +
    "email always goes to the requester, never to another address. The run takes a few minutes; the email follows.",
  inputSchema: {
    type: "object",
    properties: {
      watchlist: { type: "string", description: "Watchlist name (or id). Omit to use the default watchlist." },
      days: { type: "integer", minimum: 1, maximum: 30, default: 1, description: "Stories from how many days back to put in the email" },
    },
    additionalProperties: false,
  },
  annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
}];

export async function callTool(ds: DataSource, name: string, args: Args = {}): Promise<unknown> {
  switch (name) {
    case "list_watchlists": {
      const [lists, c] = await Promise.all([ds.watchlists(), defaultList(ds)]);
      const kind = { yours: "your default", team: "team default", first: "first watchlist; no default is set" };
      return {
        default_watchlist: c.list ? `${c.list.name} (${kind[c.fromDefault ?? "first"]})` : "All companies",
        watchlists: lists.map((l) => ({ ...l, is_default: l.id === c.list?.id })),
      };
    }
    case "watchlist_overview": {
      const choice = await chooseList(ds, str(args, "watchlist")), list = choice.list;
      const days = int(args, "days", 30, 1, 365), limit = int(args, "limit", 25, 1, 200);
      const [rows, activity] = await Promise.all([ds.watchlistStats(list?.id ?? null, days), ds.activity?.(list?.id ?? null) ?? []]);
      const act = new Map(activity.map((a) => [a.term, {
        this_week: a.this_week, usual_week: Number(a.usual_week), level: a.level,
      }]));
      const busy = activity.filter((a) => a.level === "spike" || a.level === "up");
      return {
        watchlist: list?.name ?? "All companies", ...defaultNote(choice), days, companies_total: rows.length,
        ...(busy.length ? { busier_than_usual: busy.map((a) => ({ company: a.term, this_week: a.this_week, usual_week: Number(a.usual_week), level: a.level })) } : {}),
        stories_total: rows.reduce((a, r) => a + Number(r.mentions ?? 0), 0),
        companies: rows.slice(0, limit).map((r) => ({
          company: r.term, ticker: r.ticker, category: r.category, region: r.region, active: r.enabled,
          stories: r.mentions, previous_period: r.previous, positive: r.positive, negative: r.negative,
          top_keywords: r.keywords, busiest_channel: r.top_source, last_story_at: r.last_mention_at,
          ...(act.has(String(r.term)) ? { activity: act.get(String(r.term)) } : {}),
        })),
      };
    }
    case "search_stories": {
      const company = await findCompany(ds, str(args, "company"));
      // A named company searches that company wherever it's listed; otherwise the (default) list applies.
      const choice = company && !str(args, "watchlist") ? { list: null, fromDefault: null } : await chooseList(ds, str(args, "watchlist"));
      const list = choice.list;
      const sentiment = str(args, "sentiment");
      if (sentiment && !["positive", "neutral", "negative"].includes(sentiment)) throw new ToolError("sentiment must be positive, neutral or negative");
      const dealType = str(args, "deal_type");
      if (dealType && !DEAL_TYPE_ARG.enum.includes(dealType)) throw new ToolError(`deal_type must be one of ${DEAL_TYPE_ARG.enum.join(", ")}`);
      const f: MentionFilter = {
        days: int(args, "days", 7, 1, 365), q: str(args, "query"), matched: str(args, "keyword")?.toLowerCase(),
        watchlist_id: list?.id, keyword_id: company?.id, sentiment,
        ...(args.deals_only === true ? { deals_only: true } : {}), ...(dealType ? { deal_type: dealType } : {}),
      };
      const limit = int(args, "limit", 20, 1, 50);
      const { stories, total } = await ds.mentions(f, limit);
      return {
        total_matching: total,
        showing: stories.length,
        ...(total > stories.length ? { note: `Showing the newest ${stories.length} of ${total}. Use story_stats for figures over all of them.` } : {}),
        filters: {
          watchlist: list?.name ?? "All companies", company: company?.term, keyword: f.matched, query: f.q, days: f.days, sentiment,
          deals_only: f.deals_only, deal_type: f.deal_type,
        },
        ...defaultNote(choice),
        stories,
      };
    }
    case "story_stats": {
      const company = await findCompany(ds, str(args, "company"));
      const choice = company && !str(args, "watchlist") ? { list: null, fromDefault: null } : await chooseList(ds, str(args, "watchlist"));
      const list = choice.list;
      const sentiment = str(args, "sentiment");
      if (sentiment && !["positive", "neutral", "negative"].includes(sentiment)) throw new ToolError("sentiment must be positive, neutral or negative");
      const days = int(args, "days", 7, 1, 365);
      const s = await ds.storyStats({ days, watchlist_id: list?.id, keyword_id: company?.id, sentiment, q: str(args, "query") });
      return {
        filters: { watchlist: list?.name ?? "All companies", company: company?.term, query: str(args, "query"), days, sentiment },
        ...defaultNote(choice),
        total: s.total, unread: s.unread,
        stories: s.stories, deals: s.deals, not_deals: s.not_deals, not_sorted_yet: s.unsorted, by_deal_type: s.by_deal_type,
        by_channel: s.by_source, by_company: s.by_keyword, by_sentiment: s.by_sentiment, top_outlets: s.top_outlets,
        per_day_utc: s.daily,
      };
    }
    case "list_companies": {
      const choice = await chooseList(ds, str(args, "watchlist")), list = choice.list;
      const all = await ds.companies();
      const companies = (list ? all.filter((c) => c.lists.includes(list.id)) : all)
        .sort((a, b) => a.term.localeCompare(b.term, "en", { sensitivity: "base", numeric: true }))
        .map(({ term, aliases, category, ticker, region, enabled }) => ({
          company: term, ...(aliases?.length ? { also_known_as: aliases } : {}), category, ticker, region, active: enabled,
        }));
      return { watchlist: list?.name ?? "All companies", ...defaultNote(choice), count: companies.length, companies };
    }
    case "list_keywords":
      return { keywords: await ds.keywords() };
    case "recent_runs":
      return { runs: await ds.runs(int(args, "limit", 5, 1, 20)) };
    case "run_watchlist_and_email": {
      const choice = await chooseList(ds, str(args, "watchlist")), list = choice.list;
      if (!list) {
        throw new ToolError("Name the watchlist to run: the default is all companies, and a run needs one watchlist. Use list_watchlists to see them.");
      }
      const days = int(args, "days", 1, 1, 30);
      const r = await ds.requestRun(list.id, days);
      return {
        started: true, run_id: r.run_id, watchlist: list.name, ...defaultNote(choice), email_to: r.email_to, days,
        message: `Collecting "${list.name}" now. When the run finishes (usually a few minutes), a digest of its stories ` +
          `from the last ${days === 1 ? "24 hours" : `${days} days`} goes to ${r.email_to}. Use recent_runs to follow it.`,
      };
    }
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
          "For counts and breakdowns use story_stats: it gives the same numbers as the dashboard. " +
          "When the person doesn't name a watchlist, leave the watchlist argument out: the tools then use their default " +
          'watchlist (say which one you used). Pass watchlist "all" for every company. ' +
          "Always give story links (url) when citing stories. run_watchlist_and_email starts a fresh collection and " +
          "emails the requester; use it only when the person asks for a run or an email.",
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
