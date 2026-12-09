import assert from "node:assert/strict";
import { test } from "node:test";
import { checkRequesterEmail } from "../supabase/functions/_shared/auth.ts";
import { type DataSource, handleMcp, type MentionFilter, ToolError, TOOLS } from "../supabase/functions/_shared/mcp.ts";

function fakeData() {
  const asked: Array<{ f: MentionFilter; limit: number }> = [];
  const runs: Array<{ watchlistId: number; days: number }> = [];
  const ds: DataSource = {
    watchlists: async () => [
      { id: 1, name: "Real estate companies", description: "", enabled: true, companies: 77, schedule: "off", recipients: 0, last_email_at: null },
      { id: 3, name: "Real Estate - US and Canada", description: "", enabled: true, companies: 20, schedule: "daily at 08:00 (America/Toronto)", recipients: 2, last_email_at: null },
    ],
    companies: async () => [
      { id: 56, term: "Welltower", category: "REIT", ticker: "WELL", region: "US", enabled: true, lists: [1, 3] },
      { id: 90, term: "Equinix", category: "REIT", ticker: "EQIX", region: "US", enabled: true, lists: [3] },
      { id: 91, term: "Zillow", category: "Portals", ticker: "Z", region: "US", enabled: true, lists: [1] },
    ],
    keywords: async () => [{ term: "acquisition", enabled: true, exclude: "" }],
    watchlistStats: async () => [{ term: "Welltower", mentions: 4, previous: 2, keywords: [{ term: "acquisition", n: 3 }] }],
    mentions: async (f, limit) => {
      asked.push({ f, limit });
      return [{ title: "Welltower to acquire portfolio", url: "https://n.example/1", company: "Welltower", source: "Google News",
        outlet: "Reuters", published_at: null, collected_at: "2026-12-09T00:00:00Z", sentiment: "positive",
        keywords: ["acquisition"], snippet: "", starred: false }];
    },
    runs: async () => [],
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
    ["list_watchlists", "watchlist_overview", "search_stories", "list_companies", "list_keywords", "recent_runs", "run_watchlist_and_email"]);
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
  const unnamed = await call(ds, "run_watchlist_and_email", {});
  assert.equal(unnamed.result.isError, true);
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
  assert.deepEqual(r.result.structuredContent.companies.map((c: any) => c.company), ["Welltower", "Equinix"]);
  const batch = (await handleMcp([
    { jsonrpc: "2.0", id: 1, method: "ping" },
    { jsonrpc: "2.0", method: "notifications/initialized" },
    { jsonrpc: "2.0", id: 2, method: "tools/list" },
  ], ds)) as any[];
  assert.deepEqual(batch.map((b) => b.id), [1, 2]);
});
