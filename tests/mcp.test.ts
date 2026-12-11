import assert from "node:assert/strict";
import { test } from "node:test";
import { checkRequesterEmail } from "../supabase/functions/_shared/auth.ts";
import { type DataSource, handleMcp, type MentionFilter, ToolError, TOOLS } from "../supabase/functions/_shared/mcp.ts";

function fakeData(def: Awaited<ReturnType<DataSource["defaultWatchlist"]>> = { id: null, source: "none" }) {
  const asked: Array<{ f: MentionFilter; limit: number }> = [];
  const runs: Array<{ watchlistId: number; days: number }> = [];
  const ds: DataSource = {
    watchlists: async () => [
      { id: 1, name: "Real estate companies", description: "", enabled: true, companies: 77, schedule: "off", recipients: 0, last_email_at: null },
      { id: 3, name: "Real Estate - US and Canada", description: "", enabled: true, companies: 20, schedule: "daily at 08:00 (America/Toronto)", recipients: 2, last_email_at: null },
    ],
    companies: async () => [
      { id: 56, term: "Welltower", category: "REIT", ticker: "WELL", region: "US", enabled: true, lists: [1, 3], aliases: ["Welltower Healthcare"] },
      { id: 90, term: "Equinix", category: "REIT", ticker: "EQIX", region: "US", enabled: true, lists: [3] },
      { id: 91, term: "Zillow", category: "Portals", ticker: "Z", region: "US", enabled: true, lists: [1] },
    ],
    keywords: async () => [{ term: "acquisition", enabled: true, exclude: "" }],
    watchlistStats: async () => [{ term: "Welltower", mentions: 4, previous: 2, keywords: [{ term: "acquisition", n: 3 }] }],
    storyStats: async (f) => ({ total: 42, unread: 5, by_source: [], by_keyword: [], by_sentiment: [], top_outlets: [], daily: [], f }),
    mentions: async (f, limit) => {
      asked.push({ f, limit });
      return { total: 143, stories: [{ title: "Welltower to acquire portfolio", url: "https://n.example/1", company: "Welltower", source: "Google News",
        outlet: "Reuters", published_at: null, collected_at: "2026-12-09T00:00:00Z", sentiment: "positive",
        keywords: ["acquisition"], snippet: "", starred: false }] };
    },
    runs: async () => [],
    defaultWatchlist: async () => def,
    requestRun: async (watchlistId, days) => {
      runs.push({ watchlistId, days });
      if (watchlistId === 1) throw new ToolError("Only people with an @restack.com email can request runs.");
      return { run_id: 42, email_to: "analyst@restack.com" };
    },
  };
  return { ds, asked, runs };
}
const call = async (ds: DataSource, name: string, args: Record<string, unknown> = {}) =>
  (await handleMcp({ jsonrpc: "2.0", id: 7, method: "tools/call", params: { name, arguments: args } }, ds)) as any;

test("initialize negotiates the protocol version and advertises tools", async () => {
  const { ds } = fakeData();
  const r = (await handleMcp({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-03-26" } }, ds)) as any;
  assert.equal(r.result.protocolVersion, "2025-03-26");
  assert.deepEqual(r.result.capabilities, { tools: { listChanged: false } });
  const unknown = (await handleMcp({ jsonrpc: "2.0", id: 2, method: "initialize", params: { protocolVersion: "1999-01-01" } }, ds)) as any;
  assert.equal(unknown.result.protocolVersion, "2025-06-18");
  assert.equal(await handleMcp({ jsonrpc: "2.0", method: "notifications/initialized" }, ds), null); // no reply
});

test("tools/list lists the tools with input schemas; only the run tool changes anything", async () => {
  const { ds } = fakeData();
  const r = (await handleMcp({ jsonrpc: "2.0", id: 3, method: "tools/list" }, ds)) as any;
  assert.deepEqual(r.result.tools.map((t: any) => t.name),
    ["list_watchlists", "watchlist_overview", "search_stories", "story_stats", "list_companies", "list_keywords", "recent_runs", "run_watchlist_and_email"]);
  for (const t of TOOLS) {
    assert.equal(t.inputSchema.type, "object");
    assert.equal(t.annotations.readOnlyHint, t.name !== "run_watchlist_and_email");
  }
});

test("run_watchlist_and_email resolves the list, clamps days and reports who gets the email", async () => {
  const { ds, runs } = fakeData();
  const r = await call(ds, "run_watchlist_and_email", { watchlist: "US and Canada", days: 90 });
  assert.equal(r.result.isError, false);
  assert.deepEqual(runs, [{ watchlistId: 3, days: 30 }]);
  assert.equal(r.result.structuredContent.email_to, "analyst@restack.com");
  assert.match(r.result.structuredContent.message, /last 30 days goes to analyst@restack\.com/);
  const refused = await call(ds, "run_watchlist_and_email", { watchlist: "Real estate companies" });
  assert.equal(refused.result.isError, true);
  assert.match(refused.result.content[0].text, /@restack\.com/);
  const unnamed = await call(ds, "run_watchlist_and_email", {}); // no default: the first list (id 1, refused by the fake)
  assert.equal(unnamed.result.isError, true);
  assert.deepEqual(runs.at(-1), { watchlistId: 1, days: 1 });
});

test("checkRequesterEmail allows only addresses exactly in the allowed domain", () => {
  assert.deepEqual(checkRequesterEmail(" Pat@ReStack.com ", "restack.com"), { ok: true, email: "pat@restack.com" });
  assert.equal(checkRequesterEmail("pat@restack.com", "@RESTACK.COM ").ok, true);
  for (const bad of ["pat@evil.com", "pat@mail.restack.com", "pat@restack.com.evil.com", "pat@notrestack.com",
    "restack.com", "a@b@restack.com", "", "pat @restack.com"]) {
    assert.equal(checkRequesterEmail(bad, "restack.com").ok, false, bad);
  }
  const off = checkRequesterEmail("pat@restack.com", "");
  assert.equal(off.ok, false);
  assert.match((off as { reason: string }).reason, /allowed email domain/);
});

test("search_stories resolves watchlist and company names and passes filters", async () => {
  const { ds, asked } = fakeData();
  const r = await call(ds, "search_stories", { watchlist: "us and canada", company: "WELL", keyword: "Acquisition", days: 30, limit: 500 });
  assert.equal(r.result.isError, false);
  assert.deepEqual(asked[0], { f: { days: 30, q: undefined, matched: "acquisition", watchlist_id: 3, keyword_id: 56, sentiment: undefined }, limit: 50 });
  assert.equal(r.result.structuredContent.stories[0].url, "https://n.example/1");
  assert.match(r.result.content[0].text, /Welltower to acquire portfolio/);
});

test("search_stories passes the deal filters Claude's sorting adds", async () => {
  const { ds, asked } = fakeData();
  const r = await call(ds, "search_stories", { watchlist: "all", deals_only: true, deal_type: "property_deal" });
  assert.equal(r.result.isError, false);
  assert.equal(asked[0].f.deals_only, true);
  assert.equal(asked[0].f.deal_type, "property_deal");
  const bad = await call(ds, "search_stories", { watchlist: "all", deal_type: "spaceship" });
  assert.equal(bad.result.isError, true);
  assert.match(bad.result.content[0].text, /deal_type must be one of acquisition/);
});

test("companies are found by their other names, and list_companies shows them", async () => {
  const { ds, asked } = fakeData();
  const r = await call(ds, "search_stories", { company: "welltower healthcare" });
  assert.equal(r.result.isError, false);
  assert.equal(asked[0].f.keyword_id, 56);
  const list = await call(ds, "list_companies", { watchlist: "all" });
  const well = list.result.structuredContent.companies.find((c: any) => c.company === "Welltower");
  assert.deepEqual(well.also_known_as, ["Welltower Healthcare"]);
  assert.equal("also_known_as" in list.result.structuredContent.companies.find((c: any) => c.company === "Equinix"), false);
});

test("tool mistakes come back as tool errors Claude can read, not protocol errors", async () => {
  const { ds } = fakeData();
  const r = await call(ds, "search_stories", { watchlist: "Europe" });
  assert.equal(r.result.isError, true);
  assert.match(r.result.content[0].text, /No watchlist called "Europe". Watchlists: Real estate companies; Real Estate - US and Canada/);
  const ambiguous = await call(ds, "list_companies", { watchlist: "real estate" });
  assert.match(ambiguous.result.content[0].text, /matches several watchlists/);
  const bad = (await handleMcp({ jsonrpc: "2.0", id: 9, method: "tools/call", params: { name: "drop_tables" } }, ds)) as any;
  assert.equal(bad.error.code, -32602);
  const nope = (await handleMcp({ jsonrpc: "2.0", id: 10, method: "resources/list" }, ds)) as any;
  assert.equal(nope.error.code, -32601);
});

test("list_companies filters by watchlist; batches return one reply per request", async () => {
  const { ds } = fakeData();
  const r = await call(ds, "list_companies", { watchlist: "Real Estate - US and Canada" });
  assert.deepEqual(r.result.structuredContent.companies.map((c: any) => c.company), ["Equinix", "Welltower"]);
  const batch = (await handleMcp([
    { jsonrpc: "2.0", id: 1, method: "ping" },
    { jsonrpc: "2.0", method: "notifications/initialized" },
    { jsonrpc: "2.0", id: 2, method: "tools/list" },
  ], ds)) as any[];
  assert.deepEqual(batch.map((b) => b.id), [1, 2]);
});

test("tools fall back to the default watchlist when none is named, and say so", async () => {
  const { ds, asked, runs } = fakeData({ id: 3, source: "yours" });
  const lw = await call(ds, "list_watchlists");
  assert.equal(lw.result.structuredContent.default_watchlist, "Real Estate - US and Canada (your default)");
  assert.deepEqual(lw.result.structuredContent.watchlists.map((l: any) => l.is_default), [false, true]);

  const stories = await call(ds, "search_stories", { keyword: "acquisition" });
  assert.equal(asked[0].f.watchlist_id, 3);
  assert.match(stories.result.structuredContent.used_default, /Your default/);

  const all = await call(ds, "search_stories", { watchlist: "all" });
  assert.equal(asked[1].f.watchlist_id, undefined);
  assert.equal(all.result.structuredContent.used_default, undefined);

  // A named company searches that company everywhere, not only on the default list.
  await call(ds, "search_stories", { company: "Zillow" });
  assert.equal(asked[2].f.watchlist_id, undefined);

  const companies = await call(ds, "list_companies");
  assert.deepEqual(companies.result.structuredContent.companies.map((c: any) => c.company), ["Equinix", "Welltower"]);

  await call(ds, "run_watchlist_and_email", {});
  assert.deepEqual(runs, [{ watchlistId: 3, days: 1 }]);
});

test("with no default the first watchlist by name is used; a default of all means every company", async () => {
  const { ds, runs } = fakeData();
  const companies = await call(ds, "list_companies");
  assert.equal(companies.result.structuredContent.watchlist, "Real estate companies"); // first in the order given
  assert.match(companies.result.structuredContent.used_default, /first watchlist/);
  await call(ds, "run_watchlist_and_email", {});
  assert.deepEqual(runs, [{ watchlistId: 1, days: 1 }]);
  const everyone = fakeData({ id: "all", source: "yours" });
  assert.equal((await call(everyone.ds, "list_companies")).result.structuredContent.count, 3);
  const r = await call(everyone.ds, "run_watchlist_and_email", {});
  assert.equal(r.result.isError, true);
  assert.equal(everyone.runs.length, 0);
  const team = fakeData({ id: 1, source: "team" });
  const overview = await call(team.ds, "watchlist_overview");
  assert.equal(overview.result.structuredContent.watchlist, "Real estate companies");
  assert.match(overview.result.structuredContent.used_default, /team's default/);
});

test("search_stories reports the full total and story_stats gives the dashboard figures", async () => {
  const { ds } = fakeData({ id: 3, source: "yours" });
  const r = await call(ds, "search_stories", {});
  assert.equal(r.result.structuredContent.total_matching, 143);
  assert.equal(r.result.structuredContent.showing, 1);
  assert.match(r.result.structuredContent.note, /newest 1 of 143/);
  const st = await call(ds, "story_stats", { days: 30 });
  assert.equal(st.result.structuredContent.total, 42);
  assert.equal(st.result.structuredContent.filters.watchlist, "Real Estate - US and Canada");
});
