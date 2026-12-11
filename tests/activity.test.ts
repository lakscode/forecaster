import assert from "node:assert/strict";
import { test } from "node:test";
import { activityLine, buildDigest } from "../supabase/functions/_shared/email.ts";
import { type DataSource, handleMcp } from "../supabase/functions/_shared/mcp.ts";

const act = (term: string, this_week: number, usual_week: number, level: string) => ({ term, this_week, usual_week, level, score: (this_week + 1) / (usual_week + 1) });

test("activityLine names only companies busier than usual, busiest first", () => {
  assert.equal(activityLine([]), "");
  assert.equal(activityLine([act("Prologis", 0, 3, "quiet"), act("Equinix", 2, 2, "normal"), act("Welltower", 1, 0, "new")]), "");
  assert.equal(
    activityLine([act("Blackstone", 2, 1, "up"), act("Prologis", 0, 3, "quiet"), act("Welltower", 6, 0.4, "spike")]),
    "Busier than usual: Welltower (6 stories this week, usually under 1); Blackstone (2 stories this week, usually about 1).",
  );
});

test("activityLine shows at most five companies and counts the rest", () => {
  const many = ["A", "B", "C", "D", "E", "F", "G"].map((t, i) => act(t, 10 - i, 1, "spike"));
  const line = activityLine(many);
  assert.match(line, /^Busier than usual: A \(10 stories/);
  assert.match(line, /; and 2 more\.$/);
  assert.ok(!line.includes("F ("));
});

test("the digest summary includes the busier-than-usual line", () => {
  const companies = new Map([[1, "Welltower"]]);
  const rows = [{
    keyword_id: 1, source: "google_news", source_name: "Reuters", title: "Welltower to acquire portfolio", url: "https://n.example/1",
    snippet: "", author: "", published_at: "2026-12-08T10:00:00Z", sentiment: 0, sentiment_label: "neutral", dedupe_key: "1", matched: ["acquisition"],
  }];
  const d = buildDigest({ listName: "US", rows, companies, activity: [act("Welltower", 5, 1, "spike")] });
  assert.ok(d.text.includes("Busier than usual: Welltower (5 stories this week, usually about 1)."), d.text);
  assert.ok(!buildDigest({ listName: "US", rows, companies }).text.includes("Busier than usual"));
});

test("watchlist_overview reports activity per company and who is busier than usual", async () => {
  const base = {
    watchlists: async () => [{ id: 3, name: "US", description: "", enabled: true, companies: 2, schedule: "off", recipients: 0, last_email_at: null }],
    companies: async () => [], keywords: async () => [],
    watchlistStats: async () => [{ term: "Welltower", mentions: 6 }, { term: "Equinix", mentions: 2 }],
    storyStats: async () => ({}), mentions: async () => ({ total: 0, stories: [] }), runs: async () => [],
    defaultWatchlist: async () => ({ id: 3, source: "setting" }),
    requestRun: async () => ({}),
  } as unknown as DataSource;
  const call = async (ds: DataSource) =>
    JSON.parse(((await handleMcp({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "watchlist_overview", arguments: {} } }, ds)) as any)
      .result.content[0].text);

  const withAct = await call({ ...base, activity: async () => [act("Welltower", 6, 1.5, "spike"), act("Equinix", 2, 2, "normal")] });
  assert.deepEqual(withAct.busier_than_usual, [{ company: "Welltower", this_week: 6, usual_week: 1.5, level: "spike" }]);
  assert.deepEqual(withAct.companies[1].activity, { this_week: 2, usual_week: 2, level: "normal" });

  const without = await call(base); // older database without company_activity(): no activity fields at all
  assert.equal(without.busier_than_usual, undefined);
  assert.equal(without.companies[0].activity, undefined);
});
