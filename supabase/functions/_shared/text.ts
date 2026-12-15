// Text helpers: HTML stripping, date normalisation, keyword matching and sentiment.
// Dependency-free so it runs unchanged on Deno (Edge Functions) and Node (tests).

const NAMED: Record<string, string> = {
  amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " ", mdash: "—", ndash: "–", hellip: "…",
  rsquo: "’", lsquo: "‘", ldquo: "“", rdquo: "”", copy: "©", reg: "®", trade: "™", bull: "•", middot: "·",
};

export function decodeEntities(s: string): string {
  return s.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, e: string) => {
    if (e[0] === "#") {
      const code = e[1] === "x" || e[1] === "X" ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
      return Number.isFinite(code) && code > 0 && code < 0x110000 ? String.fromCodePoint(code) : m;
    }
    return NAMED[e.toLowerCase()] ?? m;
  });
}

export function unwrapCdata(s: string): string {
  return s.replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1");
}

const SCRIPT_RE = /<(script|style|noscript)\b[^>]*>[\s\S]*?<\/\1>/gi;
const TAG_RE = /<[^>]+>/g;

export function stripHtml(value: string | null | undefined): string {
  if (!value) return "";
  let s = unwrapCdata(value).replace(SCRIPT_RE, " ").replace(TAG_RE, " ");
  s = decodeEntities(s);
  // Feeds often entity-encode their HTML, so a second pass removes the tags revealed by decoding.
  s = s.replace(SCRIPT_RE, " ").replace(TAG_RE, " ");
  return s.replace(/\s+/g, " ").trim();
}

export function truncate(value: string, limit = 400): string {
  return value.length <= limit ? value : value.slice(0, limit - 1).trimEnd() + "…";
}

/** Normalise epoch seconds / ISO / RFC-822 / GDELT (20261209T120000Z) dates to ISO-8601 UTC. */
export function toIso(value: unknown): string | null {
  if (value === null || value === undefined || value === "") return null;
  let d: Date;
  if (typeof value === "number") {
    d = new Date(value * 1000);
  } else {
    const s = String(value).trim();
    const g = s.match(/^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z$/);
    d = g ? new Date(Date.UTC(+g[1], +g[2] - 1, +g[3], +g[4], +g[5], +g[6])) : new Date(s);
  }
  if (isNaN(d.getTime())) return null;
  d.setUTCMilliseconds(0);
  return d.toISOString().replace(".000Z", "Z");
}

export async function digest(text: string): Promise<string> {
  const buf = await crypto.subtle.digest("SHA-1", new TextEncoder().encode(text));
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

export function parseExcludes(exclude: string): string[] {
  return (exclude || "").split(",").map((t) => t.trim().toLowerCase()).filter(Boolean);
}

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

// A run checks the same few hundred terms against thousands of texts. Building a pattern costs far more than
// using it, and functions have a processing (CPU) limit, so each pattern is built once and kept.
const patterns = new Map<string, RegExp>();
function pattern(key: string, build: () => RegExp): RegExp {
  let re = patterns.get(key);
  if (!re) {
    if (patterns.size >= 5_000) patterns.clear();
    patterns.set(key, re = build());
  }
  return re;
}

let lowered = { text: "", lower: "" };
/** False when a plain-letters term is certainly not in the text: much cheaper than running its pattern. */
function mayContain(text: string, term: string): boolean {
  const t = term.trim().replace(/^"|"$/g, "");
  if (!/^[\x20-\x7e]+$/.test(t)) return true;
  if (lowered.text !== text) lowered = { text, lower: text.toLowerCase() };
  return lowered.lower.includes(t.toLowerCase());
}

/** Case-insensitive whole-word / phrase match. */
export function containsTerm(text: string, term: string, plurals = false): boolean {
  if (!text || !mayContain(text, term)) return false;
  return pattern(`${plurals ? "p" : "t"}:${term}`, () => termPattern(term, plurals)).test(text || "");
}

function termPattern(term: string, plurals: boolean): RegExp {
  const t = term.trim().replace(/^"|"$/g, "");
  if (!t) return /(?!)/; // matches nothing
  // plurals: also accept the term followed by "s"/"es" (acquisition → acquisitions, merger → mergers).
  const tail = plurals && /\p{L}$/u.test(t) ? "(?:e?s)?" : "";
  return new RegExp(`(?<![\\p{L}\\p{N}_])${escapeRe(t)}${tail}(?![\\p{L}\\p{N}_])`, "iu");
}

export function isExcluded(text: string, excludes: string[]): boolean {
  return excludes.some((ex) => containsTerm(text, ex));
}

export function snippetAround(text: string, term: string, radius = 160): string {
  const m = new RegExp(escapeRe(term.trim()), "i").exec(text);
  if (!m) return truncate(text, radius * 2);
  const start = Math.max(0, m.index - radius);
  const end = Math.min(text.length, m.index + m[0].length + radius);
  return (start ? "…" : "") + text.slice(start, end).trim() + (end < text.length ? "…" : "");
}

/** Wrap multi-word terms in quotes so search engines treat them as a phrase. */
export function quoted(term: string): string {
  const t = term.trim();
  return t.includes(" ") && !t.startsWith('"') ? `"${t}"` : t;
}

const phrase = (t: string) => (t.includes(" ") ? `"${t.replace(/"/g, "")}"` : t);

/**
 * Search query for a company that must appear with at least one of `anyOf`:  "Acme Corp" (merger OR "funding round").
 * `term` may be several names of the same company:  ("Acme Corp" OR ACME) (merger OR "funding round").
 * Used for channels whose search supports OR; `or` is the operator (YouTube uses "|").
 */
export function anyQuery(term: string | string[], anyOf: string[] = [], or = " OR "): string {
  const names = (Array.isArray(term) ? term : [term]).map((t) => t.trim()).filter(Boolean);
  const who = names.length > 1 ? `(${names.map(phrase).join(or)})` : quoted(names[0] ?? "");
  const alts = anyOf.map((t) => t.trim()).filter(Boolean).map(phrase);
  return alts.length ? `${who} (${alts.join(or)})` : who;
}

/**
 * The same search as anyQuery(), split into as many queries as it takes to keep each within `max` characters
 * (GDELT refuses longer ones). Together they cover every name with every keyword.
 */
export function anyQueries(names: string[], anyOf: string[], max: number): string[] {
  const chunk = (terms: string[], fits: (part: string[]) => boolean) => {
    const parts: string[][] = [];
    for (const t of terms.map((x) => x.trim()).filter(Boolean)) {
      const last = parts.at(-1);
      if (last && fits([...last, t])) last.push(t);
      else parts.push([t]);
    }
    return parts;
  };
  return chunk(names, (n) => anyQuery(n).length <= max / 2).flatMap((who) => {
    const parts = chunk(anyOf, (k) => anyQuery(who, k).length <= max);
    return parts.length ? parts.map((k) => anyQuery(who, k)) : [anyQuery(who)];
  });
}

/** A company's names: its main name, then its aliases, without blanks or duplicates (ignoring case). */
export function companyNames(term: string, aliases: string[] = []): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of [term, ...aliases]) {
    const n = (raw ?? "").trim();
    if (n.length < 2 || seen.has(n.toLowerCase())) continue;
    seen.add(n.toLowerCase());
    out.push(n);
  }
  return out;
}

/**
 * Aliases typed as "BREIT, Blackstone Real Estate; BX": split on commas, semicolons or lines, trimmed, without
 * the main name or duplicates; at most 10, each 2-100 characters.
 */
export function parseAliases(input: string, mainName = ""): string[] {
  const main = mainName.trim().toLowerCase();
  const parts = (input ?? "").split(/[,;\n]/).map((a) => a.trim()).filter((a) => a.length <= 100 && a.toLowerCase() !== main);
  return companyNames("", parts).slice(0, 10);
}

const EXCHANGES = "NYSE American|NYSE|NASDAQ|Nasdaq|TSX-V|TSXV|TSX|AMEX|LSE|ASX|OTCQX|OTC|CSE|NEO";

/**
 * The ticker as markets write it: $BX, NYSE: BX, (NYSE:BX) or (BX). Case-sensitive and never bare, so the
 * letters "bx" in ordinary text don't count.
 */
export function containsTicker(text: string, ticker: string): boolean {
  const t = (ticker ?? "").trim().toUpperCase();
  if (!t) return false;
  const e = escapeRe(t);
  return pattern(`$:${t}`, () => new RegExp(`(?:\\$${e}|(?:${EXCHANGES})\\s*:\\s*${e}|\\(${e}\\))(?![A-Za-z0-9.])`)).test(text || "");
}

export interface CompanyRef {
  term: string;
  aliases?: string[];
  ticker?: string;
}

/** The first of the company's names (or its ticker) found in the text, or null. */
export function matchCompany(text: string, co: CompanyRef): string | null {
  for (const n of companyNames(co.term, co.aliases)) if (containsTerm(text, n)) return n;
  return co.ticker && containsTicker(text, co.ticker) ? co.ticker.trim().toUpperCase() : null;
}

/** The keywords (topics) a text contains, honouring each keyword's own exclusions. */
export function matchTopics(text: string, topics: Array<{ term: string; exclude?: string }>): string[] {
  return topics.filter((t) => containsTerm(text, t.term, true) &&!isExcluded(text, parseExcludes(t.exclude ?? ""))).map((t) => t.term);
}

// ---------------------------------------------------------------- sentiment
// A compact lexicon scorer with negation handling: fine for triaging a feed, not a model.
const POS = new Set(`good great excellent amazing awesome best better love loved loves like liked fantastic wonderful
positive success successful win wins winning won strong growth grow growing gain gains profit profitable innovative
innovation impressive happy glad pleased delighted recommend recommended reliable trusted trust easy helpful benefit
benefits improve improved improving improvement record outstanding superb brilliant leading leader award awarded
praise praised celebrate celebrated exciting excited favorite secure safe efficient boost boosted upgrade upgraded
thrive thriving robust rally soar soared surge surged breakthrough partnership launch launched`.split(/\s+/));
const NEG = new Set(`bad poor terrible awful worst worse hate hated hates dislike horrible negative fail failed fails
failure loss losses lose losing lost weak decline declined declining drop dropped fall fell falling crash crashed scam
fraud lawsuit sued sue suing problem problems issue issues bug bugs broken outage down risk risky angry upset
disappointed disappointing disappointment complaint complaints concern concerns warning warn slow expensive
overpriced layoff layoffs fired scandal breach hacked hack leak leaked vulnerable vulnerability delay delayed cancel
cancelled canceled recall recalled fine fined penalty investigation probe controversy plunge plunged slump slumped
bankrupt bankruptcy struggle struggling crisis threat toxic misleading`.split(/\s+/));
const NEGATORS = new Set(["not", "no", "never", "without", "hardly", "isnt", "wasnt", "dont", "doesnt", "didnt",
  "cannot", "cant", "wont", "aint", "nt"]);

export type SentimentLabel = "positive" | "neutral" | "negative";

export function sentiment(text: string): { score: number; label: SentimentLabel } {
  const words = ((text || "").toLowerCase().match(/[a-z']+/g) ?? []).map((w) => w.replace(/'/g, ""));
  let score = 0;
  let hits = 0;
  words.forEach((w, i) => {
    let p = POS.has(w) ? 1 : NEG.has(w) ? -1 : 0;
    if (!p) return;
    if (words.slice(Math.max(0, i - 3), i).some((prev) => NEGATORS.has(prev))) p = -p;
    score += p;
    hits++;
  });
  if (!hits) return { score: 0, label: "neutral" };
  const norm = Math.max(-1, Math.min(1, score / Math.max(3, hits)));
  const label: SentimentLabel = norm >= 0.2 ? "positive" : norm <= -0.2 ? "negative" : "neutral";
  return { score: Math.round(norm * 1000) / 1000, label };
}
