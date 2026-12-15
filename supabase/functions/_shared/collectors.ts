// One collector per channel. Each turns a keyword into a list of Items.
import { type FeedEntry, pageTitle, parseFeed } from "./feed.ts";
import { anyQueries, anyQuery, type CompanyRef, digest, matchCompany, quoted, snippetAround, stripHtml, toIso, truncate } from "./text.ts";

export interface Item {
  url: string;
  title?: string;
  snippet?: string;
  author?: string;
  sourceName?: string;
  publishedAt?: string | null;
  dedupeKey?: string;
}

export type Env = Record<string, string | undefined>;
export type FetchFn = typeof fetch;

export interface Ctx {
  fetch: FetchFn;
  env: Env;
  userAgent: string;
}

export interface Collector {
  key: string;
  label: string;
  category: "news" | "social" | "web";
  description: string;
  requires: string[]; // env var names
  /** Public site the content comes from, and the address the collector actually queries. */
  site: string;
  endpoint: string;
  /** Unfiltered streams (feeds, hashtag timelines) are matched locally against the keyword. */
  filterLocally?: boolean;
  /** Rate-limited APIs whose calls queue one after another; the runner gives them their own lane. */
  serial?: boolean;
  /**
   * anyOf: keywords that should appear with the term; channels whose search supports OR put them in the query.
   * names: every name of the company (term first, then aliases); channels whose search supports OR look for any of
   * them, the others search the term only.
   */
  search(ctx: Ctx, term: string, anyOf?: string[], names?: string[]): Promise<Item[]>;
}

// ---------------------------------------------------------------- http helpers
export class HttpError extends Error {
  status: number;
  constructor(status: number, message?: string) {
    super(message ?? `HTTP ${status}`);
    this.status = status;
  }
}

async function get(ctx: Ctx, url: string, init: RequestInit = {}): Promise<Response> {
  const res = await ctx.fetch(url, {
    ...init,
    headers: { "User-Agent": ctx.userAgent, ...(init.headers as Record<string, string> | undefined) },
    redirect: "follow",
    signal: AbortSignal.timeout(25_000),
  });
  if (!res.ok) {
    let msg: string | undefined;
    try {
      const body = await res.clone().json();
      msg = body?.message ?? body?.error?.message ?? body?.detail ?? body?.title;
    } catch { /* not JSON */ }
    throw new HttpError(res.status, msg ? `HTTP ${res.status}: ${truncate(String(msg), 140)}` : undefined);
  }
  return res;
}

const qs = (params: Record<string, string>) => new URLSearchParams(params).toString();
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// ---------------------------------------------------------------- news
const googleNews: Collector = {
  key: "google_news", label: "Google News", category: "news", requires: [],
  site: "news.google.com", endpoint: "https://news.google.com/rss/search",
  description: "Google News search RSS. Free, no key.",
  async search(ctx, term, anyOf = [], names = [term]) {
    const res = await get(ctx, `https://news.google.com/rss/search?${qs({ q: anyQuery(names, anyOf), hl: "en-US", gl: "US", ceid: "US:en" })}`);
    return parseFeed(await res.text()).map((e) => ({
      url: e.link, title: e.title, snippet: truncate(stripHtml(e.summary)),
      sourceName: e.sourceName || "Google News", publishedAt: toIso(e.published),
    }));
  },
};

/** Bing wraps article links in a click-tracker whose params change per request. */
export function unwrapBing(link: string): string {
  try {
    const u = new URL(link);
    return u.hostname.endsWith("bing.com") && u.searchParams.get("url") ? u.searchParams.get("url")! : link;
  } catch {
    return link;
  }
}

const bingNews: Collector = {
  key: "bing_news", label: "Bing News", category: "news", requires: [],
  site: "bing.com/news", endpoint: "https://www.bing.com/news/search?format=rss",
  description: "Bing News search RSS. Free, no key.",
  async search(ctx, term, anyOf = [], names = [term]) {
    const res = await get(ctx, `https://www.bing.com/news/search?${qs({ q: anyQuery(names, anyOf), format: "rss", qft: 'sortbydate="1"' })}`);
    return parseFeed(await res.text()).map((e) => ({
      url: unwrapBing(e.link), title: e.title, snippet: truncate(stripHtml(e.summary)),
      sourceName: e.sourceName || "Bing News", publishedAt: toIso(e.published),
    }));
  },
};

// GDELT allows roughly one request every 5 seconds per client, so calls are chained.
let gdeltChain: Promise<unknown> = Promise.resolve();
let gdeltLast = 0;
// GDELT accepts a query of this many characters; it refused one of 426 ("Your query was too short or too long").
const GDELT_MAX_QUERY = 214;

const gdelt: Collector = {
  key: "gdelt", label: "GDELT (global news)", category: "news", requires: [], serial: true,
  site: "gdeltproject.org (worldwide online news)", endpoint: "https://api.gdeltproject.org/api/v2/doc/doc",
  description: "GDELT DOC 2.0: worldwide online news in 65 languages. Free, no key; rate-limited.",
  search(ctx, term, anyOf = [], names = [term]) {
    // GDELT rejects words shorter than 3 characters, so short aliases are left out of its query.
    const long = names.filter((n) => n.length >= 3);
    const ask = async (query: string): Promise<Item[]> => {
      const url = `https://api.gdeltproject.org/api/v2/doc/doc?${qs({
        query, mode: "artlist", format: "json", maxrecords: "75", sort: "datedesc", timespan: "7d",
      })}`;
      for (let attempt = 0; ; attempt++) {
        const wait = 5500 - (Date.now() - gdeltLast);
        if (wait > 0) await sleep(wait);
        try {
          const res = await get(ctx, url);
          const text = await res.text();
          let data: { articles?: Array<Record<string, string>> };
          try {
            data = JSON.parse(text);
          } catch {
            // GDELT reports throttling and query errors as plain text, sometimes with status 200.
            if (/limit requests/i.test(text)) throw new HttpError(429, "HTTP 429: GDELT rate limit");
            throw new Error(truncate(text.trim(), 160));
          }
          return (data.articles ?? []).map((a) => ({
            url: a.url, title: a.title, sourceName: a.domain, publishedAt: toIso(a.seendate),
          }));
        } catch (err) {
          if (!(err instanceof HttpError && err.status === 429) || attempt >= 2) throw err;
          await sleep(10_000 * (attempt + 1));
        } finally {
          gdeltLast = Date.now();
        }
      }
    };
    const job = gdeltChain.then(async () => {
      const found = new Map<string, Item>(); // by URL: an article can match more than one part
      let answered = 0;
      let failure: unknown;
      for (const query of anyQueries(long.length ? long : [term], anyOf, GDELT_MAX_QUERY)) {
        try {
          for (const it of await ask(query)) if (!found.has(it.url)) found.set(it.url, it);
          answered++;
        } catch (err) {
          failure = err;
          break; // usually rate limiting: asking again at once would only make it worse
        }
      }
      // Keep what the parts that worked found; GDELT looks back 7 days, so a later run picks up the rest.
      if (failure && !answered) throw failure;
      if (failure) console.warn(`GDELT: part of the search for "${term}" failed: ${(failure as Error)?.message ?? failure}`);
      return [...found.values()];
    });
    gdeltChain = job.catch(() => undefined);
    return job;
  },
};

const newsApi: Collector = {
  key: "newsapi", label: "NewsAPI", category: "news", requires: ["NEWSAPI_KEY"],
  site: "newsapi.org (80,000+ news sources)", endpoint: "https://newsapi.org/v2/everything",
  description: "80,000+ news sources via newsapi.org. Needs NEWSAPI_KEY.",
  async search(ctx, term, anyOf = [], names = [term]) {
    const res = await get(ctx, `https://newsapi.org/v2/everything?${qs({ q: anyQuery(names, anyOf), sortBy: "publishedAt", pageSize: "50", language: "en" })}`,
      { headers: { "X-Api-Key": ctx.env.NEWSAPI_KEY! } });
    const data = await res.json();
    return (data.articles ?? []).map((a: Record<string, any>) => ({
      url: a.url, title: a.title ?? "", snippet: truncate(stripHtml(a.description)), author: a.author ?? "",
      sourceName: a.source?.name ?? "", publishedAt: toIso(a.publishedAt),
    }));
  },
};

// ---------------------------------------------------------------- social
const tokenCache = new Map<string, { token: string; expires: number }>();

async function cachedToken(key: string, mint: () => Promise<{ token: string; ttl: number }>): Promise<string> {
  const hit = tokenCache.get(key);
  if (hit && hit.expires > Date.now()) return hit.token;
  const { token, ttl } = await mint();
  tokenCache.set(key, { token, expires: Date.now() + (ttl - 60) * 1000 });
  return token;
}

const reddit: Collector = {
  key: "reddit", label: "Reddit", category: "social", requires: ["REDDIT_CLIENT_ID", "REDDIT_CLIENT_SECRET"],
  site: "reddit.com", endpoint: "https://oauth.reddit.com/search",
  description: "Reddit site-wide search, newest first. Needs REDDIT_CLIENT_ID and REDDIT_CLIENT_SECRET (free app at reddit.com/prefs/apps).",
  async search(ctx, term, anyOf = [], names = [term]) {
    const token = await cachedToken("reddit", async () => {
      const res = await get(ctx, "https://www.reddit.com/api/v1/access_token", {
        method: "POST",
        headers: {
          Authorization: "Basic " + btoa(`${ctx.env.REDDIT_CLIENT_ID}:${ctx.env.REDDIT_CLIENT_SECRET}`),
          "Content-Type": "application/x-www-form-urlencoded",
        },
        body: "grant_type=client_credentials",
      });
      const body = await res.json();
      return { token: body.access_token, ttl: body.expires_in ?? 3600 };
    });
    const res = await get(ctx, `https://oauth.reddit.com/search?${qs({ q: anyQuery(names, anyOf), sort: "new", limit: "50", raw_json: "1" })}`,
      { headers: { Authorization: `Bearer ${token}` } });
    const data = await res.json();
    return (data?.data?.children ?? []).map(({ data: p }: { data: Record<string, any> }) => ({
      url: `https://www.reddit.com${p.permalink}`, title: p.title ?? "",
      snippet: truncate(p.selftext || p.url || ""), author: p.author ? `u/${p.author}` : "",
      sourceName: p.subreddit_name_prefixed || "Reddit", publishedAt: toIso(p.created_utc),
    }));
  },
};

const hackerNews: Collector = {
  key: "hackernews", label: "Hacker News", category: "social", requires: [],
  site: "news.ycombinator.com", endpoint: "https://hn.algolia.com/api/v1/search_by_date",
  description: "Stories and comments via the Algolia HN API. Free, no key.",
  async search(ctx, term) {
    const res = await get(ctx, `https://hn.algolia.com/api/v1/search_by_date?${qs({ query: quoted(term), tags: "(story,comment)", hitsPerPage: "50" })}`);
    const data = await res.json();
    return (data.hits ?? []).map((h: Record<string, any>) => {
      const isComment = Boolean(h.comment_text);
      return {
        url: `https://news.ycombinator.com/item?id=${h.objectID}`,
        title: isComment ? `Comment on: ${h.story_title ?? ""}` : (h.title ?? ""),
        snippet: truncate(stripHtml(h.comment_text || h.story_text || h.url || "")),
        author: h.author ?? "", sourceName: "Hacker News", publishedAt: toIso(h.created_at_i),
      };
    });
  },
};

const mastodon: Collector = {
  key: "mastodon", label: "Mastodon", category: "social", requires: [],
  site: "mastodon.social", endpoint: "https://mastodon.social/api/v1/timelines/tag/{tag}",
  description: "Public posts on MASTODON_INSTANCE (default mastodon.social). Hashtag timeline without a token; full-text search with MASTODON_TOKEN.",
  async search(ctx, term) {
    const base = (ctx.env.MASTODON_INSTANCE || "https://mastodon.social").replace(/\/+$/, "");
    let statuses: Array<Record<string, any>>;
    if (ctx.env.MASTODON_TOKEN) {
      const res = await get(ctx, `${base}/api/v2/search?${qs({ q: term, type: "statuses", limit: "40" })}`,
        { headers: { Authorization: `Bearer ${ctx.env.MASTODON_TOKEN}` } });
      statuses = (await res.json()).statuses ?? [];
    } else {
      const tag = term.replace(/[^\p{L}\p{N}_]/gu, "");
      if (!tag) return [];
      statuses = await (await get(ctx, `${base}/api/v1/timelines/tag/${encodeURIComponent(tag)}?limit=40`)).json();
    }
    return statuses.map((s) => {
      const text = stripHtml(s.content);
      return {
        url: s.url || s.uri, title: truncate(text, 120), snippet: truncate(text),
        author: s.account?.acct ? `@${s.account.acct}` : "", sourceName: "Mastodon", publishedAt: toIso(s.created_at),
      };
    });
  },
};

const bluesky: Collector = {
  key: "bluesky", label: "Bluesky", category: "social", requires: ["BLUESKY_HANDLE", "BLUESKY_APP_PASSWORD"],
  site: "bsky.app", endpoint: "https://bsky.social/xrpc/app.bsky.feed.searchPosts",
  description: "Bluesky post search. Needs BLUESKY_HANDLE and BLUESKY_APP_PASSWORD.",
  async search(ctx, term) {
    const token = await cachedToken("bluesky", async () => {
      const res = await get(ctx, "https://bsky.social/xrpc/com.atproto.server.createSession", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ identifier: ctx.env.BLUESKY_HANDLE, password: ctx.env.BLUESKY_APP_PASSWORD }),
      });
      return { token: (await res.json()).accessJwt, ttl: 3600 };
    });
    const res = await get(ctx, `https://bsky.social/xrpc/app.bsky.feed.searchPosts?${qs({ q: quoted(term), sort: "latest", limit: "50" })}`,
      { headers: { Authorization: `Bearer ${token}` } });
    return ((await res.json()).posts ?? []).map((p: Record<string, any>) => {
      const handle = p.author?.handle ?? "";
      const text = p.record?.text ?? "";
      return {
        url: `https://bsky.app/profile/${handle}/post/${String(p.uri ?? "").split("/").pop()}`,
        title: truncate(text, 120), snippet: truncate(text), author: `@${handle}`, sourceName: "Bluesky",
        publishedAt: toIso(p.record?.createdAt ?? p.indexedAt),
      };
    });
  },
};

const youtube: Collector = {
  key: "youtube", label: "YouTube", category: "social", requires: ["YOUTUBE_API_KEY"],
  site: "youtube.com", endpoint: "https://www.googleapis.com/youtube/v3/search",
  description: "Newest matching videos via YouTube Data API v3. Needs YOUTUBE_API_KEY.",
  async search(ctx, term, anyOf = [], names = [term]) {
    const res = await get(ctx, `https://www.googleapis.com/youtube/v3/search?${qs({
      part: "snippet", q: anyQuery(names, anyOf, " | "), type: "video", order: "date", maxResults: "25", key: ctx.env.YOUTUBE_API_KEY!,
    })}`);
    return ((await res.json()).items ?? []).map((v: Record<string, any>) => ({
      url: `https://www.youtube.com/watch?v=${v.id?.videoId}`, title: stripHtml(v.snippet?.title),
      snippet: truncate(stripHtml(v.snippet?.description)), author: v.snippet?.channelTitle ?? "",
      sourceName: "YouTube", publishedAt: toIso(v.snippet?.publishedAt),
    }));
  },
};

const x: Collector = {
  key: "x", label: "X (Twitter)", category: "social", requires: ["X_BEARER_TOKEN"],
  site: "x.com", endpoint: "https://api.twitter.com/2/tweets/search/recent",
  description: "Recent posts via X API v2 recent search. Needs X_BEARER_TOKEN (paid tier).",
  async search(ctx, term, anyOf = [], names = [term]) {
    const res = await get(ctx, `https://api.twitter.com/2/tweets/search/recent?${qs({
      query: `${anyQuery(names, anyOf)} -is:retweet`, max_results: "50", "tweet.fields": "created_at,author_id",
      expansions: "author_id", "user.fields": "username",
    })}`, { headers: { Authorization: `Bearer ${ctx.env.X_BEARER_TOKEN}` } });
    const data = await res.json();
    const users = new Map<string, string>((data.includes?.users ?? []).map((u: Record<string, string>) => [u.id, u.username]));
    return (data.data ?? []).map((t: Record<string, string>) => {
      const user = users.get(t.author_id) ?? "i";
      return {
        url: `https://x.com/${user}/status/${t.id}`, title: truncate(t.text ?? "", 120), snippet: truncate(t.text ?? ""),
        author: `@${user}`, sourceName: "X", publishedAt: toIso(t.created_at),
      };
    });
  },
};

// ---------------------------------------------------------------- custom websites & feeds
export interface Feed {
  id: number;
  name: string;
  url: string;
  kind: "rss" | "page";
}

/** Downloaded once per run, then matched against every keyword. */
export async function downloadFeed(ctx: Ctx, feed: Feed): Promise<string> {
  return (await get(ctx, feed.url)).text();
}

// A feed is matched against every company in turn: read it once, not once per company.
let lastFeed: { body: string; entries: Array<{ e: FeedEntry; text: string }> } | null = null;
function feedEntries(body: string) {
  if (lastFeed?.body !== body) lastFeed = { body, entries: parseFeed(body).map((e) => ({ e, text: stripHtml(e.summary) })) };
  return lastFeed.entries;
}

/** Items of a downloaded feed or page that name the company (any of its names, or its ticker). */
export async function matchFeed(feed: Feed, body: string, company: string | CompanyRef): Promise<Item[]> {
  const co = typeof company === "string" ? { term: company } : company;
  if (feed.kind === "rss") {
    return feedEntries(body)
      .map((x) => ({ ...x, name: matchCompany(`${x.e.title} ${x.text}`, co) }))
      .filter((x) => x.name !== null)
      .map(({ e, text, name }) => ({
        url: e.link || feed.url, title: e.title, snippet: truncate(snippetAround(text, name!)),
        author: e.author, sourceName: feed.name, publishedAt: toIso(e.published),
      }));
  }
  const text = stripHtml(body);
  const name = matchCompany(text, co);
  if (name === null) return [];
  const snip = snippetAround(text, name);
  // One mention per distinct passage, so new text on the same page is picked up as a new mention.
  return [{
    url: feed.url, title: pageTitle(body) || feed.name, snippet: truncate(snip), sourceName: feed.name,
    dedupeKey: `${feed.url}#${await digest(snip)}`,
  }];
}

const websites: Collector = {
  key: "web", label: "Websites & RSS feeds", category: "web", requires: [], filterLocally: true,
  site: "Your own list (Sources tab)", endpoint: "Each feed or page URL you add",
  description: "Your own list of sites and feeds (Sources tab), matched locally.",
  search: () => Promise.resolve([]), // handled by the runner via downloadFeed/matchFeed
};

export const COLLECTORS: Collector[] = [
  googleNews, bingNews, gdelt, newsApi, reddit, hackerNews, mastodon, bluesky, youtube, x, websites,
];
export const BY_KEY = new Map(COLLECTORS.map((c) => [c.key, c]));

export const missingConfig = (c: Collector, env: Env) => c.requires.filter((name) => !env[name]);

/** Mastodon queries whichever instance is configured, so its site and endpoint depend on the env. */
function siteFor(c: Collector, env: Env): { site: string; endpoint: string } {
  if (c.key !== "mastodon") return { site: c.site, endpoint: c.endpoint };
  const base = (env.MASTODON_INSTANCE || "https://mastodon.social").replace(/\/+$/, "");
  return {
    site: base.replace(/^https?:\/\//, ""),
    endpoint: env.MASTODON_TOKEN ? `${base}/api/v2/search` : `${base}/api/v1/timelines/tag/{tag}`,
  };
}

export function catalogue(env: Env) {
  return COLLECTORS.map((c) => ({
    key: c.key, label: c.label, category: c.category, description: c.description, ...siteFor(c, env),
    configured: missingConfig(c, env).length === 0, missing: missingConfig(c, env),
  }));
}
