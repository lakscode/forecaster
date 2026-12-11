// Company aliases and tickers. Run with: npm test
import assert from "node:assert/strict";
import { test } from "node:test";

import { type Ctx, matchFeed } from "../supabase/functions/_shared/collectors.ts";
import { type MentionRow, runCollection, type Store, toRows } from "../supabase/functions/_shared/runner.ts";
import { planStories } from "../supabase/functions/_shared/stories.ts";
import {
  anyQuery, companyNames, containsTicker, matchCompany, parseAliases,
} from "../supabase/functions/_shared/text.ts";
import { triageRequest } from "../supabase/functions/_shared/triage.ts";

const blackstone = { id: 1, term: "Blackstone", exclude: "", aliases: ["BREIT", "Blackstone Real Estate"], ticker: "BX" };

test("anyQuery puts every company name in one OR group", () => {
  assert.equal(anyQuery(["Blackstone", "BREIT", "Blackstone Real Estate"], ["acquisition", "funding round"]),
    '(Blackstone OR BREIT OR "Blackstone Real Estate") (acquisition OR "funding round")');
  assert.equal(anyQuery(["Blackstone"], ["merger"]), "Blackstone (merger)");
  assert.equal(anyQuery("Blackstone Inc", []), '"Blackstone Inc"');
  assert.equal(anyQuery(["Blackstone", "BREIT"], ["merger"], " | "), "(Blackstone | BREIT) (merger)");
});

test("companyNames and parseAliases drop blanks, duplicates and the main name", () => {
  assert.deepEqual(companyNames("Blackstone", ["BREIT", "breit", " ", "X", "Blackstone"]), ["Blackstone", "BREIT"]);
  assert.deepEqual(parseAliases("BREIT, blackstone; Blackstone Real Estate,,\nBREIT", "Blackstone"), ["BREIT", "Blackstone Real Estate"]);
  assert.equal(parseAliases(Array.from({ length: 15 }, (_, i) => `Name ${i}`).join(","), "X").length, 10);
  assert.deepEqual(parseAliases(`${"a".repeat(101)}, ok`, "X"), ["ok"]);
});

test("tickers count only when written the way markets write them", () => {
  assert.ok(containsTicker("Blackstone (NYSE: BX) agreed", "BX"));
  assert.ok(containsTicker("Blackstone (NYSE:BX) agreed", "bx"));
  assert.ok(containsTicker("Loading up on $BX today", "BX"));
  assert.ok(containsTicker("Blackstone Inc. (BX) said", "BX"));
  assert.ok(containsTicker("RioCan (TSX: REI.UN) sold a mall", "REI.UN"));
  assert.ok(!containsTicker("the bx train", "BX"), "lower case in prose");
  assert.ok(!containsTicker("BX is a route", "BX"), "bare upper case");
  assert.ok(!containsTicker("$BXP rose", "BX"), "a longer ticker");
  assert.ok(!containsTicker("anything", ""));
});

test("matchCompany finds the main name, an alias, or the ticker", () => {
  assert.equal(matchCompany("Blackstone buys Tricon", blackstone), "Blackstone");
  assert.equal(matchCompany("BREIT limits withdrawals", blackstone), "BREIT");
  assert.equal(matchCompany("Fund (NYSE: BX) raises", blackstone), "BX");
  assert.equal(matchCompany("Brookfield buys a mall", blackstone), null);
});

test("locally filtered channels keep stories that use an alias or the ticker", async () => {
  const rows = toRows(blackstone, "web", [
    { url: "https://a.example/1", title: "BREIT sells apartment portfolio" },
    { url: "https://a.example/2", title: "Shares of $BX rally after deal" },
    { url: "https://a.example/3", title: "Unrelated story about bx routes" },
  ], true);
  assert.deepEqual(rows.map((r) => r.url), ["https://a.example/1", "https://a.example/2"]);

  const rss = `<rss><channel>
    <item><title>BREIT buys logistics park</title><link>https://f.example/1</link><description>The fund BREIT bought it.</description></item>
    <item><title>Other news</title><link>https://f.example/2</link></item></channel></rss>`;
  const items = await matchFeed({ id: 1, name: "Feed", url: "https://f.example/rss", kind: "rss" }, rss, blackstone);
  assert.deepEqual(items.map((i) => i.url), ["https://f.example/1"]);
  assert.match(items[0].snippet ?? "", /BREIT/);
  assert.equal((await matchFeed({ id: 1, name: "Feed", url: "https://f.example/rss", kind: "rss" }, rss, "Blackstone")).length, 0);
});

test("a run searches OR-capable channels for every name, and others for the main name", async () => {
  const urls: string[] = [];
  const store: Store = {
    keywords: async () => [blackstone],
    enabledSources: async () => new Set(["google_news", "hackernews"]),
    feeds: async () => [],
    insertMentions: async (rows: MentionRow[]) => rows,
    settings: async () => ({ retention_days: 0, webhook_url: "" }),
    purgeOlderThan: async () => {},
    finishRun: async () => {},
    topics: async () => [{ id: 9, term: "acquisition", exclude: "" }],
  };
  const ctx: Ctx = {
    env: {}, userAgent: "test",
    fetch: (async (input: string | URL | Request) => {
      urls.push(decodeURIComponent(String(input)).replace(/\+/g, " "));
      return new Response(String(input).includes("algolia") ? JSON.stringify({ hits: [] }) : "<rss><channel></channel></rss>", { status: 200 });
    }) as typeof fetch,
  };
  await runCollection(store, ctx, { runId: 1 });
  assert.ok(urls.some((u) => u.includes('q=(Blackstone OR BREIT OR "Blackstone Real Estate") (acquisition)')), urls.join("\n"));
  assert.ok(urls.some((u) => u.includes("hn.algolia.com") && u.includes("query=Blackstone&")), urls.join("\n"));
});

test("grouping ignores every name of the company when comparing headlines", () => {
  const names = new Map([[1, "Blackstone BREIT Blackstone Real Estate BX"]]);
  const t0 = Date.parse("2026-12-08T10:00:00Z");
  const plan = planStories(
    [{ id: 2, keyword_id: 1, title: "BREIT sells Tricon stake to Starwood for $1 billion", ts: t0, story_id: null }],
    [{ id: 1, keyword_id: 1, title: "Blackstone sells Tricon stake to Starwood for $1 billion", ts: t0, story_id: 50 }],
    names,
  );
  assert.deepEqual(plan.join, [{ mention_id: 2, story_id: 50 }]);
});

test("Claude is told the company's other names and ticker", () => {
  const req = triageRequest([
    { id: 1, company: "Blackstone", aliases: ["BREIT"], ticker: "BX", headlines: ["BREIT sells stake"], snippet: "", matched: [], sources: 1 },
    { id: 2, company: "Prologis", headlines: ["Prologis buys park"], snippet: "", matched: [], sources: 1 },
  ]);
  const msg = (req.messages as Array<{ content: string }>)[0].content;
  const stories = JSON.parse(msg.slice(msg.indexOf("["), msg.lastIndexOf("]") + 1));
  assert.deepEqual(stories[0].also_known_as, ["BREIT", "ticker BX"]);
  assert.equal("also_known_as" in stories[1], false);
  assert.match(String(req.system), /also_known_as/);
});
