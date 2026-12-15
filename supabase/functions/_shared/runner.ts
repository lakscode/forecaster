// A collection run: every enabled collector x every company to collect, then filter, dedupe and store.
// When the store supplies topic keywords, only results naming the company AND one of those keywords are kept.
// Storage is behind the Store interface so the logic is testable without Supabase.
import {
  BY_KEY, COLLECTORS, downloadFeed, type Collector, type Ctx, type Feed, type Item, matchFeed, missingConfig,
} from "./collectors.ts";
import { errorDetails, Logger } from "./log.ts";
import { safeGroupStories, type StoryStore } from "./stories.ts";
import { type Classify, triageStories, type TriageStore } from "./triage.ts";
import { companyNames, isExcluded, matchCompany, matchTopics, parseExcludes, sentiment } from "./text.ts";

export interface Keyword {
  id: number;
  term: string;
  exclude: string;
  /** Other names of a company (BREIT, Blackstone Real Estate); searched and matched like the term. */
  aliases?: string[];
  /** Matched when written as $BX, NYSE: BX or (BX). */
  ticker?: string;
}

export interface Settings {
  retention_days: number;
  webhook_url: string;
}

export interface MentionRow {
  /** Set once stored. */
  id?: number;
  keyword_id: number;
  source: string;
  source_name: string;
  title: string;
  url: string;
  snippet: string;
  author: string;
  published_at: string | null;
  sentiment: number;
  sentiment_label: string;
  dedupe_key: string;
  /** The topic keywords the result contains. */
  matched?: string[];
  /** The story it was grouped into (stories.ts). */
  story_id?: number | null;
}

/** Story grouping and AI triage are optional: a store without them stores mentions only. */
export interface Store extends Partial<StoryStore>, Partial<TriageStore> {
  /** Enabled keywords: all of them, one keyword, or the companies on one watchlist. */
  keywords(keywordId?: number | null, watchlistId?: number | null): Promise<Keyword[]>;
  enabledSources(): Promise<Set<string>>;
  feeds(): Promise<Feed[]>;
  /** Insert, ignoring (keyword_id, dedupe_key) duplicates. Returns only the rows that were new. */
  insertMentions(rows: MentionRow[]): Promise<MentionRow[]>;
  settings(): Promise<Settings>;
  purgeOlderThan(days: number): Promise<void>;
  finishRun(runId: number, status: string, newMentions: number, summary: Summary): Promise<void>;
  /** When each (keyword, channel) search last ran, keyed `${keywordId}:${source}`, in epoch ms. Optional. */
  lastChecks?(): Promise<Map<string, number>>;
  /** Remember that these searches ran now, so the next run starts with the ones checked longest ago. */
  markChecked?(pairs: Array<{ keyword_id: number; source: string }>): Promise<void>;
  /**
   * Enabled topic keywords. When present, a result is kept only if it also contains one of them, and
   * channels that support OR search for "company (keyword OR keyword …)". Absent: keep every match.
   */
  topics?(): Promise<Keyword[]>;
}

/**
 * Per channel: new mentions, distinct errors (at most 10), searches not run for lack of time (deferred), and
 * searches (or feed downloads) attempted and failed, for the channel health panel (source_health()).
 */
export type Summary = Record<string, { new: number; errors: string[]; deferred?: number; searches?: number; failed?: number }>;

export function toRows(kw: Keyword, source: string, items: Item[], filterLocally: boolean, topics?: Keyword[]): MentionRow[] {
  const excludes = parseExcludes(kw.exclude);
  const seen = new Set<string>();
  const out: MentionRow[] = [];
  for (const it of items) {
    if (!it.url || !/^https?:\/\//.test(it.url)) continue;
    const text = `${it.title ?? ""} ${it.snippet ?? ""}`;
    if (filterLocally && matchCompany(text, kw) === null) continue;
    if (isExcluded(text, excludes)) continue;
    const matched = topics ? matchTopics(text, topics) : undefined;
    if (matched && !matched.length) continue; // names the company but none of the keywords
    const key = it.dedupeKey ?? it.url;
    if (seen.has(key)) continue;
    seen.add(key);
    const s = sentiment(text);
    out.push({
      keyword_id: kw.id, source, source_name: it.sourceName ?? "", title: it.title || it.url, url: it.url,
      snippet: it.snippet ?? "", author: it.author ?? "", published_at: it.publishedAt ?? null,
      sentiment: s.score, sentiment_label: s.label, dedupe_key: key, ...(matched ? { matched } : {}),
    });
  }
  return out;
}

function errMessage(err: unknown): string {
  if (err instanceof Error) {
    if (err.name === "TimeoutError" || err.name === "AbortError") return "Timed out";
    // fetch() network failures hide the reason (DNS, TLS, reset) in err.cause.
    const cause = (err as Error & { cause?: { code?: string; message?: string } }).cause;
    if (err.message === "fetch failed" && cause) return `Network error: ${cause.code ?? cause.message ?? "unknown"}`;
    return err.message || err.name;
  }
  return String(err);
}

/** Small promise pool: at most `limit` tasks at once; none is started once full() says so. */
async function pool(tasks: Array<() => Promise<void>>, limit: number, full: () => boolean) {
  let next = 0;
  const worker = async () => {
    while (next < tasks.length && !full()) await tasks[next++]();
  };
  await Promise.all(Array.from({ length: Math.min(limit, tasks.length) }, worker));
}

/** Below this, a Claude request would likely be cut off by the function's time limit. */
export const MIN_TRIAGE_MS = 15_000;

/** How long searches already going when the budget ends may take to finish before they are stopped. */
export const SEARCH_GRACE_MS = 10_000;
/** Logs are saved this often during a run, so a run that is cut off still shows how far it got. */
const LOG_FLUSH_MS = 5_000;

export interface RunOptions {
  runId: number;
  keywordId?: number | null;
  watchlistId?: number | null;
  budgetMs?: number;
  graceMs?: number;
  /** Start no more searches after this many results: reading them uses the function's processing (CPU) limit. */
  maxResults?: number;
  concurrency?: number;
  log?: Logger;
  /** Sends a request to Claude; when set (and the store supports it), new stories are sorted after collecting. */
  classify?: Classify;
  triageBudgetMs?: number;
  /** Epoch ms by which sorting must be over, so the whole run fits the function's time limit. */
  triageDeadline?: number;
  triageMaxStories?: number;
}

export async function runCollection(store: Store, ctx: Ctx, opts: RunOptions) {
  const log = (opts.log ?? new Logger()).withRun(opts.runId);
  const started = Date.now();
  const summary: Summary = {};
  const newRows: MentionRow[] = [];
  const keywordTerms = new Map<number, string>();
  // Every name of each company (and its ticker), for grouping: headlines are compared without them.
  const groupingNames = new Map<number, string>();
  const record = (source: string, added = 0, error?: string) => {
    const s = (summary[source] ??= { new: 0, errors: [] });
    s.new += added;
    if (error && !s.errors.includes(error) && s.errors.length < 10) s.errors.push(error);
  };
  /** Count one search (or feed download) for a channel, and whether it failed. */
  const attempt = (source: string, failed = false) => {
    const s = (summary[source] ??= { new: 0, errors: [] });
    s.searches = (s.searches ?? 0) + 1;
    if (failed) s.failed = (s.failed ?? 0) + 1;
  };
  let status = "ok";

  // Save logs from the start and then every few seconds, one save at a time.
  let flushing = log.flush();
  const flushTimer = setInterval(() => { flushing = flushing.then(() => log.flush()); }, LOG_FLUSH_MS);

  // Set when the time for searching is over. Searches still going are aborted, and anything they return late
  // is dropped: they count as deferred, so they go first in the next run.
  const stop = new AbortController();
  const searchCtx: Ctx = {
    ...ctx,
    fetch: ((input: string | URL | Request, init: RequestInit = {}) => {
      if (stop.signal.aborted) return Promise.reject(new Error("The run's time for searching is over"));
      return ctx.fetch(input, { ...init, signal: init.signal ? AbortSignal.any([init.signal, stop.signal]) : stop.signal });
    }) as typeof fetch,
  };
  const saving = new Set<Promise<void>>();
  let results = 0;

  try {
    const [found, enabled, topics] = await Promise.all([
      store.keywords(opts.keywordId, opts.watchlistId), store.enabledSources(), store.topics ? store.topics() : undefined,
    ]);
    // With topic filtering on but no keywords, every result would be dropped: don't search at all.
    const keywords = topics && !topics.length ? [] : found;
    const topicTerms = topics?.map((t) => t.term) ?? [];
    keywords.forEach((k) => {
      keywordTerms.set(k.id, k.term);
      groupingNames.set(k.id, [...companyNames(k.term, k.aliases), k.ticker ?? ""].join(" "));
    });
    const active = COLLECTORS.filter((c) => enabled.has(c.key) && missingConfig(c, ctx.env).length === 0);
    const unconfigured = COLLECTORS.filter((c) => enabled.has(c.key) && missingConfig(c, ctx.env).length > 0);
    log.info("run", `Run started: ${keywords.length} compan${keywords.length === 1 ? "y" : "ies"}${topics ? ` × ${topics.length} keyword(s)` : ""}, ${active.length} channel(s)`, {
      keywords: keywords.map((k) => k.term), ...(topics ? { topics: topicTerms } : {}), channels: active.map((c) => c.key),
    });
    if (unconfigured.length) {
      log.info("run", "Skipping enabled channels that have no credentials", {
        channels: unconfigured.map((c) => ({ key: c.key, missing: missingConfig(c, ctx.env) })),
      });
    }
    if (topics && !topics.length) {
      log.warn("run", "No active keywords on the Keywords tab: nothing to collect (company results are kept only when they contain a keyword)");
    } else if (!keywords.length) log.warn("run", "No active companies to collect");

    const save = async (kw: Keyword, col: Collector, items: Item[], label: string) => {
      const rows = toRows(kw, col.key, items, col.filterLocally ?? false, topics);
      try {
        const added = await store.insertMentions(rows);
        newRows.push(...added);
        record(col.key, added.length);
        log.debug(label, `${items.length} result(s), ${rows.length} kept, ${added.length} new`, { keyword: kw.term });
      } catch (err) {
        record(col.key, 0, `Saving failed: ${errMessage(err)}`);
        log.error(label, `Could not save mentions for "${kw.term}"`, { keyword: kw.term, rows: rows.length, ...errorDetails(err) });
      }
    };

    const store_ = async (kw: Keyword, col: Collector, items: Item[], label = col.key) => {
      if (stop.signal.aborted) return;
      results += items.length;
      const job = save(kw, col, items, label);
      saving.add(job);
      await job.finally(() => saving.delete(job));
    };

    // A watchlist can hold more searches than one run's budget allows, so runs rotate: searches checked
    // longest ago (or never) go first, and whatever doesn't fit is deferred to the next run.
    let lastChecks = new Map<string, number>();
    try {
      if (store.lastChecks) lastChecks = await store.lastChecks();
    } catch (err) {
      log.warn("run", "Could not read search rotation; searching in list order", errorDetails(err));
    }
    const checked: Array<{ keyword_id: number; source: string }> = [];

    // Rate-limited channels (GDELT) queue internally; in the shared pool their waiting calls would hold
    // worker slots and stall every other channel, so they run in a lane of their own.
    type Task = { run: () => Promise<void>; label: string; last: number; done?: boolean };
    const tasks: Task[] = [];
    const serialTasks: Task[] = [];
    for (const col of active) {
      if (col.key === "web") {
        if (!keywords.length) continue;
        for (const feed of await store.feeds()) {
          // One download covers every keyword, so feeds always go first.
          tasks.push({ label: "web", last: -Infinity, run: async () => {
            let body: string;
            try {
              body = await downloadFeed(searchCtx, feed);
              if (stop.signal.aborted) return;
              attempt("web");
            } catch (err) {
              if (stop.signal.aborted) return;
              attempt("web", true);
              record("web", 0, `${feed.name}: ${errMessage(err)}`);
              log.warn("web", `Could not download "${feed.name}"`, { feed: feed.url, ...errorDetails(err) });
              return;
            }
            for (const kw of keywords) await store_(kw, col, await matchFeed(feed, body, kw), `web:${feed.name}`);
          } });
        }
      } else {
        const lane = col.serial ? serialTasks : tasks;
        for (const kw of keywords) {
          lane.push({ label: col.key, last: lastChecks.get(`${kw.id}:${col.key}`) ?? -Infinity, run: async () => {
            let items: Item[];
            try {
              items = await col.search(searchCtx, kw.term, topicTerms, companyNames(kw.term, kw.aliases));
              if (stop.signal.aborted) return; // not marked as checked, so it goes first next time
              checked.push({ keyword_id: kw.id, source: col.key });
              attempt(col.key);
            } catch (err) {
              if (stop.signal.aborted) return;
              checked.push({ keyword_id: kw.id, source: col.key });
              attempt(col.key, true);
              record(col.key, 0, errMessage(err)); // one failing source must not stop the run
              log.warn(col.key, `Search failed for "${kw.term}": ${errMessage(err)}`, { keyword: kw.term, ...errorDetails(err) });
              return;
            }
            await store_(kw, col, items);
          } });
        }
      }
    }
    // Stable sort: equal ages keep list order, so never-checked searches run in keyword order.
    const byAge = (a: Task, b: Task) => (a.last === b.last ? 0 : a.last < b.last ? -1 : 1);
    tasks.sort(byAge);
    serialTasks.sort(byAge);

    const deadline = Date.now() + (opts.budgetMs ?? 120_000);
    const runnable = (lane: Task[]) => lane.map((t) => async () => {
      await t.run();
      if (!stop.signal.aborted) t.done = true;
    });
    // One slow search (GDELT can wait and retry for nearly two minutes) must not hold up the whole run:
    // the platform would stop the function before the run's result is saved. The rate-limited lane makes only
    // a few searches per run, so the result limit doesn't apply to it.
    const maxResults = opts.maxResults ?? Infinity;
    const late = () => Date.now() > deadline;
    const full = () => late() || results >= maxResults;
    let cutoff: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([
      Promise.all([pool(runnable(tasks), opts.concurrency ?? 6, full), pool(runnable(serialTasks), 1, late)]),
      new Promise((r) => (cutoff = setTimeout(r, Math.max(0, deadline + (opts.graceMs ?? SEARCH_GRACE_MS) - Date.now())))),
    ]);
    clearTimeout(cutoff);
    stop.abort();
    await Promise.all(saving); // results being saved right now still count
    const unfinished = [...tasks, ...serialTasks].filter((t) => !t.done);
    for (const t of unfinished) {
      const s = (summary[t.label] ??= { new: 0, errors: [] });
      s.deferred = (s.deferred ?? 0) + 1;
    }
    if (unfinished.length) {
      log.info("run", `${unfinished.length} search(es) deferred to the next run (${results >= maxResults ? "this run's size limit" : "time budget"} reached); they go first next time`, {
        budget_ms: opts.budgetMs ?? 120_000, max_results: opts.maxResults, results, deferred: unfinished.length,
      });
    }
    if (checked.length && store.markChecked) {
      try {
        await store.markChecked(checked);
      } catch (err) {
        log.warn("run", "Could not save search rotation", errorDetails(err));
      }
    }

    // Same news from several outlets becomes one story; then Claude sorts the stories that are new.
    if (newRows.length && store.groupingCandidates && store.applyStoryPlan) {
      const placed = await safeGroupStories(store as StoryStore, newRows, groupingNames, log);
      for (const r of newRows) if (r.id !== undefined && placed.has(r.id)) r.story_id = placed.get(r.id)!;
    }
    if (opts.classify && store.pendingStories && store.saveTriage && store.triageFailed) {
      // Save the collection's logs first: if the function is stopped while Claude sorts, they are not lost.
      await log.flush();
      const budgetMs = Math.min(opts.triageBudgetMs ?? 60_000, (opts.triageDeadline ?? Infinity) - Date.now());
      try {
        if (budgetMs < MIN_TRIAGE_MS) {
          log.info("ai", "No time left in this run for Claude to sort stories; they are sorted on the next run", { budget_ms: budgetMs });
        } else {
          await triageStories(store as TriageStore, opts.classify, { budgetMs, maxStories: opts.triageMaxStories, log });
        }
      } catch (err) {
        log.warn("ai", `Could not sort stories with Claude: ${errMessage(err)}`, errorDetails(err));
      }
    }

    const settings = await store.settings();
    await store.purgeOlderThan(settings.retention_days);
    if (newRows.length && settings.webhook_url) await notify(ctx, settings.webhook_url, newRows, keywordTerms, log);

    const sources = Object.values(summary);
    const failed = sources.filter((s) => s.errors.length && !s.new).length;
    status = !failed ? "ok" : failed < sources.length ? "partial" : "failed";
  } catch (err) {
    status = "failed";
    summary._run = { new: 0, errors: [errMessage(err)] };
    log.error("run", `Run failed: ${errMessage(err)}`, errorDetails(err));
  }
  clearInterval(flushTimer);
  await flushing;
  const finish = { status, new_mentions: newRows.length, duration_ms: Date.now() - started };
  if (status === "ok") log.info("run", `Run finished: ${newRows.length} new mention(s)`, { ...finish, summary });
  else log.warn("run", `Run finished with status ${status}: ${newRows.length} new mention(s)`, { ...finish, summary });
  try {
    await store.finishRun(opts.runId, status, newRows.length, summary);
  } catch (err) {
    log.error("run", "Could not record run result", errorDetails(err));
  }
  await log.flush();
  return { status, newMentions: newRows.length, summary, rows: newRows };
}

/** Slack / Teams compatible {"text": …} message summarising new mentions. */
async function notify(ctx: Ctx, url: string, rows: MentionRow[], terms: Map<number, string>, log: Logger) {
  const lines = [`*${rows.length} new mention(s)* from REstack Forecaster`];
  for (const r of rows.slice(0, 10)) {
    lines.push(`• [${terms.get(r.keyword_id) ?? ""}] ${BY_KEY.get(r.source)?.label ?? r.source}: ${r.title.slice(0, 140)} <${r.url}>`);
  }
  if (rows.length > 10) lines.push(`…and ${rows.length - 10} more`);
  try {
    const res = await ctx.fetch(url, {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ text: lines.join("\n") }), signal: AbortSignal.timeout(15_000),
    });
    if (!res.ok) log.warn("webhook", `Alert webhook answered HTTP ${res.status}`, { status: res.status });
    else log.info("webhook", `Alert sent for ${rows.length} new mention(s)`);
  } catch (err) {
    log.warn("webhook", `Alert webhook failed: ${errMessage(err)}`, errorDetails(err));
  }
}
