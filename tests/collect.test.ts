// Run with: npm test   (Node 22.18+ runs TypeScript directly)
import assert from "node:assert/strict";
import { test } from "node:test";

import { catalogue, matchFeed, unwrapBing, type Ctx } from "../supabase/functions/_shared/collectors.ts";
import { parseFeed } from "../supabase/functions/_shared/feed.ts";
import { type MentionRow, runCollection, type Store, type Summary } from "../supabase/functions/_shared/runner.ts";
import { anyQueries, anyQuery, containsTerm, isExcluded, parseExcludes, sentiment, stripHtml, toIso } from "../supabase/functions/_shared/text.ts";

test("containsTerm matches whole words and phrases", () => {
  assert.ok(containsTerm("We love REstack tools", "restack"));
  assert.ok(!containsTerm("restacked shelves", "restack"));
  assert.ok(containsTerm("Best property management software 2026", "property management software"));
  assert.ok(containsTerm("Ça marche à Montréal", "Montréal"));
});

test("exclude terms", () => {
  const ex = parseExcludes("jobs, hiring ,");
  assert.deepEqual(ex, ["jobs", "hiring"]);
  assert.ok(isExcluded("REstack is hiring", ex));
  assert.ok(!isExcluded("REstack launches product", ex));
});

test("sentiment with negation", () => {
  assert.equal(sentiment("Great product, excellent support").label, "positive");
  assert.equal(sentiment("Terrible outage, customers angry").label, "negative");
  assert.equal(sentiment("This is not good").label, "negative");
  assert.equal(sentiment("It isn't good at all").label, "negative");
  assert.equal(sentiment("The meeting is on Tuesday").label, "neutral");
});

test("toIso handles GDELT, RFC-822, epoch and junk", () => {
  assert.equal(toIso("20261209T120000Z"), "2026-12-09T12:00:00Z");
  assert.equal(toIso("Wed, 09 Dec 2026 12:00:00 GMT"), "2026-12-09T12:00:00Z");
  assert.equal(toIso(0), "1970-01-01T00:00:00Z");
  assert.equal(toIso("garbage"), null);
});

test("stripHtml decodes entity-encoded HTML", () => {
  assert.equal(stripHtml("&lt;a href=&quot;x&quot;&gt;Hello&lt;/a&gt; &amp; bye&#8230;"), "Hello & bye…");
  assert.equal(stripHtml("<![CDATA[<p>Hi <b>there</b></p>]]>"), "Hi there");
});

test("parseFeed reads RSS (Google News style) and Atom", () => {
  const rss = `<?xml version="1.0"?><rss><channel><title>t</title>
    <item><title>REstack expands &amp; grows</title><link>https://example.com/a</link>
      <description>&lt;a href="https://x"&gt;REstack&lt;/a&gt;</description>
      <pubDate>Wed, 09 Dec 2026 12:00:00 GMT</pubDate><source url="https://pub">The Pub</source></item>
  </channel></rss>`;
  const [e] = parseFeed(rss);
  assert.equal(e.title, "REstack expands & grows");
  assert.equal(e.link, "https://example.com/a");
  assert.equal(e.sourceName, "The Pub");
  assert.equal(stripHtml(e.summary), "REstack");

  const atom = `<feed xmlns="http://www.w3.org/2005/Atom"><entry><title type="html">Post</title>
    <link rel="replies" href="https://example.com/c"/><link rel="alternate" href="https://example.com/p?a=1&amp;b=2"/>
    <author><name>Ann</name></author><updated>2026-12-09T10:00:00Z</updated><summary>Body</summary></entry></feed>`;
  const [a] = parseFeed(atom);
  assert.equal(a.link, "https://example.com/p?a=1&b=2");
  assert.equal(a.author, "Ann");
  assert.equal(a.published, "2026-12-09T10:00:00Z");
});

test("unwrapBing returns the real article URL", () => {
  assert.equal(unwrapBing("http://www.bing.com/news/apiclick.aspx?ref=FexRss&url=https%3a%2f%2fnews.example%2fa&tid=123"), "https://news.example/a");
  assert.equal(unwrapBing("https://news.example/b"), "https://news.example/b");
});

test("matchFeed for web pages creates one deduped mention per passage", async () => {
  const feed = { id: 1, name: "Site", url: "https://example.com", kind: "page" as const };
  const html = "<html><title>News</title><body><script>REstack()</script>REstack wins award</body></html>";
  const [m] = await matchFeed(feed, html, "REstack");
  assert.equal(m.title, "News");
  assert.match(m.snippet!, /wins award/);
  assert.match(m.dedupeKey!, /^https:\/\/example\.com#[0-9a-f]{40}$/);
  assert.deepEqual(await matchFeed(feed, html, "absent"), []);
});

test("catalogue flags channels missing credentials", () => {
  const cat = catalogue({ YOUTUBE_API_KEY: "k" });
  assert.equal(cat.find((c) => c.key === "youtube")!.configured, true);
  assert.deepEqual(cat.find((c) => c.key === "reddit")!.missing, ["REDDIT_CLIENT_ID", "REDDIT_CLIENT_SECRET"]);
  assert.equal(cat.find((c) => c.key === "google_news")!.configured, true);
});

// ---------------------------------------------------------------- full run with a fake store and fake HTTP
function memoryStore(enabled: string[]) {
  const mentions: MentionRow[] = [];
  const finished: Array<{ status: string; n: number; summary: Summary }> = [];
  const store: Store = {
    keywords: async () => [{ id: 1, term: "REstack", exclude: "jobs" }],
    enabledSources: async () => new Set(enabled),
    feeds: async () => [
      { id: 1, name: "Blog", url: "https://blog.example/rss", kind: "rss" },
      { id: 2, name: "Broken", url: "https://down.example/rss", kind: "rss" },
    ],
    insertMentions: async (rows) => {
      const fresh = rows.filter((r) => !mentions.some((m) => m.keyword_id === r.keyword_id && m.dedupe_key === r.dedupe_key));
      mentions.push(...fresh);
      return fresh;
    },
    settings: async () => ({ retention_days: 90, webhook_url: "https://hooks.example/x" }),
    purgeOlderThan: async () => {},
    finishRun: async (_id, status, n, summary) => void finished.push({ status, n, summary }),
  };
  return { store, mentions, finished };
}

function fakeFetch(webhooks: string[]): typeof fetch {
  return (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    const ok = (body: string, type = "application/json") => new Response(body, { status: 200, headers: { "Content-Type": type } });
    if (url.startsWith("https://hn.algolia.com")) {
      return ok(JSON.stringify({ hits: [
        { objectID: "1", title: "REstack is great", created_at_i: 1765274400 },
        { objectID: "2", title: "REstack jobs board", created_at_i: 1765274400 },
      ] }));
    }
    if (url.startsWith("https://blog.example")) {
      return ok(`<rss><channel><item><title>Why REstack works</title><link>https://blog.example/1</link></item>
        <item><title>Unrelated</title><link>https://blog.example/2</link></item></channel></rss>`, "application/rss+xml");
    }
    if (url.startsWith("https://hooks.example")) {
      webhooks.push(String(init?.body));
      return ok("ok");
    }
    return new Response("nope", { status: 503 });
  }) as typeof fetch;
}

test("runCollection filters, dedupes, records errors and notifies", async () => {
  const webhooks: string[] = [];
  const { store, mentions, finished } = memoryStore(["hackernews", "web", "youtube"]);
  const ctx: Ctx = { fetch: fakeFetch(webhooks), env: {}, userAgent: "test" };

  const first = await runCollection(store, ctx, { runId: 1 });
  assert.equal(first.newMentions, 2); // HN story + matching blog post; "jobs" excluded; youtube skipped (no key)
  assert.deepEqual(mentions.map((m) => m.url).sort(), ["https://blog.example/1", "https://news.ycombinator.com/item?id=1"]);
  assert.equal(mentions.find((m) => m.source === "hackernews")!.sentiment_label, "positive");
  assert.equal(first.summary.web.errors[0], "Broken: HTTP 503");
  assert.equal(first.status, "ok"); // web still produced results despite one broken feed
  assert.equal(first.summary.youtube, undefined);
  assert.equal(webhooks.length, 1);
  assert.match(webhooks[0], /2 new mention/);

  const second = await runCollection(store, ctx, { runId: 2 });
  assert.equal(second.newMentions, 0); // deduped across runs
  assert.equal(webhooks.length, 1); // no alert when nothing is new
  assert.equal(finished.length, 2);
});

test("runCollection defers work past the time budget without failing the run", async () => {
  const { store } = memoryStore(["hackernews"]);
  const ctx: Ctx = { fetch: fakeFetch([]), env: {}, userAgent: "test" };
  const r = await runCollection(store, ctx, { runId: 3, budgetMs: -1 });
  assert.deepEqual(r.summary.hackernews, { new: 0, errors: [], deferred: 1 });
  assert.equal(r.status, "ok");
});

test("runs rotate: searches checked longest ago go first, deferred ones lead the next run", async () => {
  const { store } = memoryStore(["hackernews"]);
  const terms = ["Alpha", "Bravo", "Charlie", "Delta"];
  store.keywords = async () => terms.map((term, i) => ({ id: i + 1, term, exclude: "" }));
  const checks = new Map<string, number>([["1:hackernews", 2000], ["2:hackernews", 1000]]); // 3 and 4 never checked
  let clock = 5000;
  store.lastChecks = async () => new Map(checks);
  store.markChecked = async (pairs) => pairs.forEach((p) => checks.set(`${p.keyword_id}:${p.source}`, clock++));

  const searched: string[] = [];
  const slowFetch = (async (input: string | URL | Request) => {
    searched.push(new URL(String(input)).searchParams.get("query") ?? "");
    await new Promise((r) => setTimeout(r, 40));
    return new Response(JSON.stringify({ hits: [] }), { status: 200, headers: { "Content-Type": "application/json" } });
  }) as typeof fetch;
  const ctx: Ctx = { fetch: slowFetch, env: {}, userAgent: "test" };

  // Unlimited budget: never-checked first (in list order), then oldest check first.
  await runCollection(store, ctx, { runId: 10, concurrency: 1 });
  assert.deepEqual(searched.map((q) => q.replace(/"/g, "")), ["Charlie", "Delta", "Bravo", "Alpha"]);

  // Tight budget: only the first search starts; the rest are deferred and lead the next run.
  searched.length = 0;
  const tight = await runCollection(store, ctx, { runId: 11, concurrency: 1, budgetMs: 10 });
  assert.equal(searched.length, 1);
  assert.equal(searched[0].replace(/"/g, ""), "Charlie"); // checked longest ago in run 10
  assert.equal(tight.summary.hackernews.deferred, 3);
  assert.equal(tight.status, "ok");

  searched.length = 0;
  await runCollection(store, ctx, { runId: 12, concurrency: 1 });
  assert.deepEqual(searched.map((q) => q.replace(/"/g, "")), ["Delta", "Bravo", "Alpha", "Charlie"]);
});

test("a search that hangs is stopped after the grace time, deferred, and goes first next run", async () => {
  const { Logger } = await import("../supabase/functions/_shared/log.ts");
  const saved: string[] = [];
  const log = new Logger(null, async (entries) => void saved.push(...entries.map((e) => e.message)));
  const { store } = memoryStore(["hackernews"]);
  store.keywords = async () => ["Alpha", "Bravo"].map((term, i) => ({ id: i + 1, term, exclude: "" }));
  const checked: number[] = [];
  store.markChecked = async (pairs) => void checked.push(...pairs.map((p) => p.keyword_id));
  let aborted = false;
  let answerLate = () => {};
  let inserts = 0;
  const insert = store.insertMentions;
  store.insertMentions = async (rows) => { inserts++; return insert(rows); };
  const empty = () => new Response(JSON.stringify({ hits: [] }), { status: 200, headers: { "Content-Type": "application/json" } });
  // Alpha answers at once. Bravo ignores the abort and answers only after the run has finished.
  const hangingFetch = ((input: string | URL | Request, init?: RequestInit) => {
    if (String(input).includes("Alpha")) return Promise.resolve(empty());
    init?.signal?.addEventListener("abort", () => (aborted = true));
    return new Promise<Response>((r) => (answerLate = () => r(empty())));
  }) as typeof fetch;

  const origLog = console.log;
  console.log = () => {};
  try {
    const began = Date.now();
    const r = await runCollection(store, { fetch: hangingFetch, env: {}, userAgent: "test" }, { runId: 20, log, budgetMs: 30, graceMs: 30 });
    assert.ok(Date.now() - began < 2_000, "the run does not wait for the hanging search");
    assert.equal(r.status, "ok");
    assert.equal(r.summary.hackernews.deferred, 1);
    assert.equal(r.summary.hackernews.searches, 1);
    assert.deepEqual(checked, [1], "the stopped search is not marked as checked");
    assert.ok(aborted, "its request is aborted");
    const before = inserts;
    answerLate();
    await new Promise((res) => setTimeout(res, 20));
    assert.equal(inserts, before, "a late answer is dropped");
    assert.ok(saved.some((m) => m.startsWith("Run finished")));
  } finally {
    console.log = origLog;
  }
});

test("a run stops starting searches at its result limit and defers the rest", async () => {
  const { store } = memoryStore(["hackernews"]);
  store.keywords = async () => ["Alpha", "Bravo", "Charlie"].map((term, i) => ({ id: i + 1, term, exclude: "" }));
  const checked: number[] = [];
  store.markChecked = async (pairs) => void checked.push(...pairs.map((p) => p.keyword_id));
  const hits = Array.from({ length: 5 }, (_, i) => ({ objectID: String(i), title: `Alpha Bravo Charlie ${i}`, url: `https://e.com/${i}`, created_at: "2026-12-09T10:00:00Z" }));
  const fetch5 = (async () => new Response(JSON.stringify({ hits }), { status: 200, headers: { "Content-Type": "application/json" } })) as typeof fetch;
  const r = await runCollection(store, { fetch: fetch5, env: {}, userAgent: "test" }, { runId: 30, concurrency: 1, maxResults: 8 });
  assert.equal(r.summary.hackernews.searches, 2);
  assert.equal(r.summary.hackernews.deferred, 1);
  assert.deepEqual(checked, [1, 2]);
  assert.equal(r.status, "ok");
});

test("anyQueries keeps each query within the limit and covers every name and keyword", () => {
  const topics = ["acquisition", "merger", "funding round", "private equity", "conference", "keynote speaker", "award"];
  const names = ["Brookfield", "Brookfield Asset Management", "Brookfield Properties"];
  const qs = anyQueries(names, topics, 90);
  assert.ok(qs.length > 1);
  for (const q of qs) assert.ok(q.length <= 90, q);
  const has = (q: string, t: string) => q.includes(t.includes(" ") ? `"${t}"` : t);
  for (const n of names) for (const t of topics) assert.ok(qs.some((q) => has(q, n) && has(q, t)), `${n} + ${t}`);
  assert.deepEqual(anyQueries(["Acme"], ["merger", "IPO"], 200), [anyQuery("Acme", ["merger", "IPO"])], "short searches are unchanged");
  assert.deepEqual(anyQueries(["Acme"], [], 200), ["Acme"]);
});

test("logs are saved while a run is still going", async () => {
  const { Logger } = await import("../supabase/functions/_shared/log.ts");
  const saved: string[] = [];
  const log = new Logger(null, async (entries) => void saved.push(...entries.map((e) => e.message)));
  const origLog = console.log;
  console.log = () => {};
  try {
    log.withRun(21).info("run", "Run requested");
    const { store } = memoryStore(["hackernews"]);
    let atSearch: string[] = [];
    const ctx: Ctx = { env: {}, userAgent: "test", fetch: (async () => {
      await new Promise((r) => setTimeout(r, 5_300)); // past one save interval
      atSearch = [...saved];
      return new Response(JSON.stringify({ hits: [] }), { status: 200, headers: { "Content-Type": "application/json" } });
    }) as typeof fetch };
    await runCollection(store, ctx, { runId: 21, log });
    assert.equal(atSearch[0], "Run requested");
    assert.ok(atSearch.some((m) => m.startsWith("Run started")), "saved before the search finished");
  } finally {
    console.log = origLog;
  }
});

test("runCollection logs start, failures and finish, then flushes to the sink", async () => {
  const { Logger } = await import("../supabase/functions/_shared/log.ts");
  const saved: Array<{ level: string; source: string; message: string; run_id: number | null }> = [];
  const log = new Logger(null, async (entries) => void saved.push(...entries));
  const { store } = memoryStore(["hackernews", "web"]);
  const ctx: Ctx = { fetch: fakeFetch([]), env: {}, userAgent: "test" };

  const origError = console.error, origWarn = console.warn, origLog = console.log;
  console.error = console.warn = console.log = () => {}; // keep test output clean
  try {
    await runCollection(store, ctx, { runId: 7, log });
  } finally {
    console.error = origError; console.warn = origWarn; console.log = origLog;
  }

  assert.ok(saved.length >= 3);
  assert.ok(saved.every((e) => e.run_id === 7));
  assert.match(saved[0].message, /^Run started: 1 company, 2 channel\(s\)/);
  const feedWarn = saved.find((e) => e.source === "web" && e.level === "warn");
  assert.match(feedWarn!.message, /Could not download "Broken"/);
  assert.match(saved.at(-1)!.message, /^Run finished/);
  assert.ok(!saved.some((e) => e.level === "debug"), "debug entries stay in the console only");
});

test("a failing insert is logged as an error without aborting the run", async () => {
  const { Logger } = await import("../supabase/functions/_shared/log.ts");
  const saved: Array<{ level: string; message: string }> = [];
  const log = new Logger(null, async (entries) => void saved.push(...entries));
  const { store } = memoryStore(["hackernews"]);
  store.insertMentions = async () => { throw new Error("permission denied for table mentions"); };
  const ctx: Ctx = { fetch: fakeFetch([]), env: {}, userAgent: "test" };
  const origError = console.error, origWarn = console.warn, origLog = console.log;
  console.error = console.warn = console.log = () => {};
  try {
    const r = await runCollection(store, ctx, { runId: 8, log });
    assert.equal(r.status, "failed");
    assert.deepEqual(r.summary.hackernews.errors, ["Saving failed: permission denied for table mentions"]);
  } finally {
    console.error = origError; console.warn = origWarn; console.log = origLog;
  }
  assert.ok(saved.some((e) => e.level === "error" && /Could not save mentions for "REstack"/.test(e.message)));
});

test("catalogue lists the site and queried address for every channel", () => {
  const cat = catalogue({});
  for (const c of cat) {
    assert.ok(c.site, `${c.key} has a site`);
    assert.ok(c.endpoint, `${c.key} has an endpoint`);
  }
  assert.equal(cat.find((c) => c.key === "google_news")!.endpoint, "https://news.google.com/rss/search");
  const masto = catalogue({ MASTODON_INSTANCE: "https://fosstodon.org/", MASTODON_TOKEN: "t" }).find((c) => c.key === "mastodon")!;
  assert.equal(masto.site, "fosstodon.org");
  assert.equal(masto.endpoint, "https://fosstodon.org/api/v2/search");
});

test("readBearer strips the Bearer prefix and recognises user JWTs", async () => {
  const { readBearer, safeEqual } = await import("../supabase/functions/_shared/auth.ts");
  assert.deepEqual(readBearer("Bearer aaa.bbb.ccc"), { kind: "jwt", token: "aaa.bbb.ccc" });
  assert.deepEqual(readBearer("bearer   aaa.bbb.ccc "), { kind: "jwt", token: "aaa.bbb.ccc" });
  assert.equal(readBearer("Bearer sb_publishable_xyz").kind, "not-a-user-token");
  assert.equal(readBearer("").kind, "missing");
  assert.equal(readBearer(null).kind, "missing");
  assert.ok(safeEqual("secret", "secret"));
  assert.ok(!safeEqual("secret", "secreT"));
  assert.ok(!safeEqual("", ""));
});

// ---------------------------------------------------------------- schedule
test("zonedToUtc handles fixed offsets and DST", async () => {
  const { zonedToUtc } = await import("../supabase/functions/_shared/schedule.ts");
  assert.equal(zonedToUtc(2026, 12, 9, 9, 0, "Asia/Kolkata").toISOString(), "2026-12-09T03:30:00.000Z");
  assert.equal(zonedToUtc(2026, 12, 9, 9, 0, "America/New_York").toISOString(), "2026-12-09T14:00:00.000Z"); // EST
  assert.equal(zonedToUtc(2026, 7, 9, 9, 0, "America/New_York").toISOString(), "2026-07-09T13:00:00.000Z"); // EDT
  assert.equal(zonedToUtc(2026, 12, 9, 9, 0, "UTC").toISOString(), "2026-12-09T09:00:00.000Z");
});

test("interval schedule", async () => {
  const { isDue, nextRunAt } = await import("../supabase/functions/_shared/schedule.ts");
  const s = { schedule_mode: "interval" as const, interval_minutes: 30, daily_times: ["09:00"], timezone: "UTC" };
  const now = new Date("2026-12-09T10:00:00Z");
  assert.ok(isDue(s, null, now));
  assert.ok(isDue(s, new Date("2026-12-09T09:30:10Z"), now)); // within the 30 s slack
  assert.ok(!isDue(s, new Date("2026-12-09T09:45:00Z"), now));
  assert.equal(nextRunAt(s, new Date("2026-12-09T09:45:00Z"), now)!.toISOString(), "2026-12-09T10:15:00.000Z");
  assert.ok(!isDue({ ...s, schedule_mode: "off" }, null, now));
  assert.equal(nextRunAt({ ...s, schedule_mode: "off" }, null, now), null);
});

test("daily schedule runs once per slot in the chosen timezone", async () => {
  const { isDue, nextRunAt } = await import("../supabase/functions/_shared/schedule.ts");
  // 09:00 and 17:30 India time = 03:30 and 12:00 UTC
  const s = { schedule_mode: "daily" as const, interval_minutes: 30, daily_times: ["09:00", "17:30"], timezone: "Asia/Kolkata" };
  const at = (iso: string) => new Date(iso);
  assert.ok(!isDue(s, null, at("2026-12-09T03:25:00Z")), "before 09:00 IST, and yesterday's 17:30 slot is outside the catch-up window");
  assert.ok(isDue(s, at("2026-12-08T12:00:00Z"), at("2026-12-09T03:31:00Z")), "09:00 IST passed, last run was yesterday");
  assert.ok(!isDue(s, at("2026-12-09T03:31:00Z"), at("2026-12-09T03:36:00Z")), "already ran for the 09:00 slot");
  assert.ok(isDue(s, at("2026-12-09T03:31:00Z"), at("2026-12-09T12:03:00Z")), "17:30 IST slot");
  assert.ok(isDue(s, at("2026-12-08T12:00:00Z"), at("2026-12-09T09:00:00Z")), "missed 09:00 IST slot is caught up 5.5 h later");
  assert.ok(!isDue(s, at("2026-12-08T12:00:00Z"), at("2026-12-09T10:00:00Z")), "but not 6.5 h later (outside the catch-up window)");
  assert.equal(nextRunAt(s, at("2026-12-09T03:31:00Z"), at("2026-12-09T05:00:00Z"))!.toISOString(), "2026-12-09T12:00:00.000Z");
  assert.equal(nextRunAt(s, at("2026-12-09T12:01:00Z"), at("2026-12-09T13:00:00Z"))!.toISOString(), "2026-12-10T03:30:00.000Z");
});

test("a watchlist run asks the store for that list's companies only", async () => {
  const { store } = memoryStore(["hackernews"]);
  const asked: Array<[number | null | undefined, number | null | undefined]> = [];
  const lists: Record<number, Array<{ id: number; term: string; exclude: string }>> = {
    7: [{ id: 21, term: "Zillow", exclude: "" }, { id: 22, term: "Redfin", exclude: "" }],
  };
  store.keywords = async (keywordId, watchlistId) => {
    asked.push([keywordId, watchlistId]);
    return watchlistId ? lists[watchlistId] ?? [] : [{ id: 1, term: "REstack", exclude: "" }];
  };
  const searched: string[] = [];
  const ctx: Ctx = {
    fetch: (async (input: string | URL | Request) => {
      searched.push((new URL(String(input)).searchParams.get("query") ?? "").replace(/"/g, ""));
      return new Response(JSON.stringify({ hits: [] }), { status: 200, headers: { "Content-Type": "application/json" } });
    }) as typeof fetch,
    env: {}, userAgent: "test",
  };
  await runCollection(store, ctx, { runId: 20, watchlistId: 7 });
  assert.deepEqual(asked, [[undefined, 7]]);
  assert.deepEqual(searched.sort(), ["Redfin", "Zillow"]);
});

test("anyQuery puts the keywords in an OR group; matchTopics honours each keyword's exclusions", async () => {
  const { anyQuery, matchTopics } = await import("../supabase/functions/_shared/text.ts");
  assert.equal(anyQuery("Welltower", ["acquisition", "funding round"]), 'Welltower (acquisition OR "funding round")');
  assert.equal(anyQuery("Digital Realty", ["IPO"], " | "), '"Digital Realty" (IPO)');
  assert.equal(anyQuery("Prologis", []), "Prologis");
  const topics = [{ term: "acquisition", exclude: "customer acquisition" }, { term: "merger" }];
  assert.deepEqual(matchTopics("Prologis completes acquisition of warehouses", topics), ["acquisition"]);
  assert.deepEqual(matchTopics("Prologis customer acquisition costs", topics), []);
  assert.deepEqual(matchTopics("Prologis Q3 earnings", topics), []);
  assert.deepEqual(matchTopics("Welltower Notches $6.2B in Acquisitions During 2Q", topics), ["acquisition"]); // plural
  assert.deepEqual(matchTopics("Two mergers announced", topics), ["merger"]);
  assert.deepEqual(matchTopics("Acquisitional strategy", topics), []); // not a plural
});

test("with topic keywords, only results naming the company and a keyword are kept, and searches carry the keywords", async () => {
  const { store, mentions } = memoryStore(["google_news", "hackernews"]);
  store.keywords = async () => [{ id: 5, term: "Welltower", exclude: "" }];
  store.topics = async () => [{ id: 90, term: "acquisition", exclude: "" }, { id: 91, term: "merger", exclude: "" }];
  const queries: string[] = [];
  const ctx: Ctx = {
    fetch: (async (input: string | URL | Request) => {
      const u = new URL(String(input));
      queries.push(u.searchParams.get("q") ?? u.searchParams.get("query") ?? "");
      if (u.hostname === "news.google.com") {
        return new Response(`<rss><channel>
          <item><title>Welltower announces acquisition of senior housing portfolio</title><link>https://n.example/1</link></item>
          <item><title>Welltower Q3 earnings beat estimates</title><link>https://n.example/2</link></item>
        </channel></rss>`, { status: 200, headers: { "Content-Type": "application/rss+xml" } });
      }
      return new Response(JSON.stringify({ hits: [
        { objectID: "7", title: "Welltower merger talk", created_at_i: 1765274400 },
        { objectID: "8", title: "Welltower dividend", created_at_i: 1765274400 },
      ] }), { status: 200, headers: { "Content-Type": "application/json" } });
    }) as typeof fetch,
    env: {}, userAgent: "test",
  };
  const r = await runCollection(store, ctx, { runId: 30 });
  assert.equal(r.newMentions, 2);
  const kept = mentions.map((m) => `${m.title} [${m.matched?.join(",")}]`).sort();
  assert.deepEqual(kept, [
    "Welltower announces acquisition of senior housing portfolio [acquisition]",
    "Welltower merger talk [merger]",
  ]);
  assert.ok(queries.includes("Welltower (acquisition OR merger)"), queries.join(" | ")); // Google News: OR query
  assert.ok(queries.includes("Welltower"), queries.join(" | ")); // Hacker News: no OR support, filtered locally
});

test("with topic filtering on and no keywords, nothing is searched", async () => {
  const { store } = memoryStore(["hackernews"]);
  store.topics = async () => [];
  let calls = 0;
  const ctx: Ctx = { fetch: (async () => { calls++; return new Response("{}"); }) as typeof fetch, env: {}, userAgent: "test" };
  const r = await runCollection(store, ctx, { runId: 31 });
  assert.equal(calls, 0);
  assert.equal(r.newMentions, 0);
});

// ---------------------------------------------------------------- watchlist email digest
function row(id: number, title: string, matched: string[], extra: Partial<MentionRow> = {}): MentionRow {
  return {
    keyword_id: id, source: "google_news", source_name: "Reuters", title, url: `https://news.example/${encodeURIComponent(title)}`,
    snippet: "", author: "", published_at: "2026-12-08T10:00:00Z", sentiment: 0, sentiment_label: "neutral",
    dedupe_key: title, matched, ...extra,
  };
}

test("digest: 2-3 line summary, subject, and every headline linked", async () => {
  const { buildDigest, summaryLines } = await import("../supabase/functions/_shared/email.ts");
  const companies = new Map([[1, "Welltower"], [2, "Prologis"]]);
  const rows = [
    row(1, "Welltower to acquire <senior> housing portfolio", ["acquisition"], { sentiment_label: "positive" }),
    row(1, "Welltower merger talks", ["merger"]),
    row(2, "Prologis completes acquisition", ["acquisition"], { source_name: "Bloomberg" }),
  ];
  const lines = summaryLines("US & Canada", rows, companies);
  assert.ok(lines.length >= 2 && lines.length <= 3, lines.join("\n"));
  assert.equal(lines[0], "3 new stories for US & Canada from 2 sources, covering 2 companies.");
  assert.equal(lines[1], "Most covered: Welltower (2), Prologis (1). Top keywords: acquisition (2), merger (1).");
  const d = buildDigest({ listName: "US & Canada", rows, companies, appUrl: "https://forecaster.example" });
  assert.equal(d.subject, "US & Canada: 3 new stories (Welltower, Prologis)");
  for (const r of rows) assert.ok(d.html.includes(`href="${r.url}"`), `link for ${r.title}`);
  assert.ok(d.html.includes("&lt;senior&gt;"), "headlines are HTML-escaped");
  assert.ok(d.text.includes("https://forecaster.example"));
  assert.equal(buildDigest({ listName: "X", rows: [], companies }).subject, "X: no new stories");
});

test("sendMail gets an app token, then posts to Graph sendMail for the sender mailbox", async () => {
  const { sendMail } = await import("../supabase/functions/_shared/email.ts");
  const calls: Array<{ url: string; body: string }> = [];
  const ctx: Ctx = {
    env: { M365_TENANT_ID: "tenant-1", M365_CLIENT_ID: "client-1", M365_CLIENT_SECRET: "s3cret", M365_SENDER: "forecaster@restack.example" },
    userAgent: "test",
    fetch: (async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      calls.push({ url, body: String(init?.body ?? "") });
      if (url.includes("login.microsoftonline.com")) return new Response(JSON.stringify({ access_token: "tok", expires_in: 3600 }), { status: 200 });
      return new Response(null, { status: 202 });
    }) as typeof fetch,
  };
  await sendMail(ctx, ["a@restack.example", "b@restack.example"], { subject: "S", html: "<p>h</p>", text: "h" });
  assert.equal(calls[0].url, "https://login.microsoftonline.com/tenant-1/oauth2/v2.0/token");
  assert.match(calls[0].body, /grant_type=client_credentials/);
  assert.equal(calls[1].url, "https://graph.microsoft.com/v1.0/users/forecaster%40restack.example/sendMail");
  const msg = JSON.parse(calls[1].body).message;
  assert.equal(msg.subject, "S");
  assert.deepEqual(msg.toRecipients.map((r: { emailAddress: { address: string } }) => r.emailAddress.address), ["a@restack.example", "b@restack.example"]);

  await assert.rejects(sendMail({ ...ctx, env: {} }, ["a@restack.example"], { subject: "S", html: "", text: "" }), /Email is not set up/);
});

test("runs count each channel's searches and failures for the channel health panel", async () => {
  const { store } = memoryStore(["hackernews", "web"]);
  const ctx: Ctx = { fetch: fakeFetch([]), env: {}, userAgent: "test" };
  const r = await runCollection(store, ctx, { runId: 40 });
  assert.equal(r.summary.hackernews.searches, 1);
  assert.equal(r.summary.hackernews.failed ?? 0, 0); // only stored when something failed
  assert.equal(r.summary.web.searches, 2); // two feed downloads
  assert.equal(r.summary.web.failed, 1); // "Broken" answered 503
});
