// Grouping: the same news reported by several outlets becomes one story per company.
// Two items are the same story when their headlines share most of their significant words (after dropping
// the company's own name, filler words and the outlet suffix) and they were published within a few days of
// each other. Pure logic here; storage is behind StoryStore so it is testable without Supabase.
import { errorDetails, type Logger } from "./log.ts";

/** A mention as grouping sees it. ts in epoch ms. */
export interface GroupItem {
  id: number;
  keyword_id: number;
  title: string;
  ts: number;
  story_id: number | null;
}

export interface StoryPlan {
  /** Mentions that join a story that already exists. */
  join: Array<{ mention_id: number; story_id: number }>;
  /** New stories, each with its mentions (new ones, and older ones that had no story yet). */
  create: Array<{ keyword_id: number; headline: string; mention_ids: number[] }>;
}

export interface StoryStore {
  /** Mentions of these companies dated on/after `sinceIso`, with their story (null = none yet). */
  groupingCandidates(keywordIds: number[], sinceIso: string): Promise<GroupItem[]>;
  /** Write the plan; returns the new stories' ids in plan.create order. */
  applyStoryPlan(plan: StoryPlan): Promise<number[]>;
}

/** Items published further apart than this are never the same story. */
export const STORY_WINDOW_MS = 3 * 86_400_000;

const STOP = new Set(`a an and are as at be been but by can could did do does for from had has have how in into is it its
its may more most new news no not of on or our over says said say should so than that the their them then there these
they this to up us was we were what when where which who will with would you your after amid about against all also
any before being between both during each few here just like now off once only other out own same some such through
under until very via vs while why yet report reports reported update updates live today week year exclusive breaking
video watch read more sources source according per`.split(/\s+/));

const MULTIPLIERS: Array<[RegExp, string]> = [
  [/(\d)\s*(?:bn|b|bln)\b/g, "$1 billion"],
  [/(\d)\s*(?:mn|mln|m|mm)\b/g, "$1 million"],
  [/(\d)\s*k\b/g, "$1 thousand"],
];

/** Remove a trailing " - Reuters" / " | Bloomberg" outlet name (short tail after the last separator). */
export function stripOutlet(title: string): string {
  const m = title.match(/^(.*\S)\s+[-–—|:]\s+([^-–—|]{2,60})$/);
  if (m && m[2].trim().split(/\s+/).length <= 6 && m[1].length >= 20) return m[1].trim();
  return title.trim();
}

const fold = (s: string) => s.normalize("NFKD").replace(/[̀-ͯ]/g, "").toLowerCase();

/** Crude stemming so "acquires", "acquired" and "acquisition" compare equal. */
function stem(w: string): string {
  if (/^\d/.test(w)) return w.replace(/\.0+$/, "");
  if (w.length > 5) return w.slice(0, 5);
  return w.length > 3 && w.endsWith("s") ? w.slice(0, -1) : w;
}

/** Significant, stemmed words of a headline, without the company's own name. */
export function titleTokens(title: string, company = ""): Set<string> {
  let t = fold(stripOutlet(title)).replace(/[’']s\b/g, "");
  for (const [re, to] of MULTIPLIERS) t = t.replace(re, to);
  const drop = new Set(fold(company).split(/[^a-z0-9]+/).filter(Boolean));
  const out = new Set<string>();
  for (const raw of t.split(/[^a-z0-9.$€£]+/)) {
    const w = raw.replace(/^[.$€£]+|[.]+$/g, "");
    if (!w || STOP.has(w) || drop.has(w)) continue;
    if (w.length < 2 && !/^\d/.test(w)) continue;
    out.add(stem(w));
  }
  return out;
}

/** How alike two headlines are (0..1), or 0 when they are not the same story. */
export function similarity(a: Set<string>, b: Set<string>): number {
  if (!a.size || !b.size) return 0;
  let inter = 0;
  for (const w of a) if (b.has(w)) inter++;
  const small = Math.min(a.size, b.size);
  const jaccard = inter / (a.size + b.size - inter);
  if (small < 2) return 0; // a one-word headline says too little to group on
  if (small <= 3) return inter === small && jaccard >= 0.5 ? jaccard : 0;
  if (jaccard >= 0.5) return jaccard;
  if (inter >= 4 && inter / small >= 0.75) return inter / small; // a short headline inside a longer one
  return 0;
}

interface Cluster {
  storyId: number | null;
  members: Array<{ item: GroupItem; tokens: Set<string>; fresh: boolean }>;
}

/**
 * Decide stories for `fresh` mentions (which have none yet) against `existing` mentions of the same companies.
 * Each fresh mention joins the most similar story (or ungrouped mention) of its company within the window,
 * or starts a new story. Grouping never crosses companies.
 */
export function planStories(
  fresh: GroupItem[], existing: GroupItem[], companies: Map<number, string>, windowMs = STORY_WINDOW_MS,
): StoryPlan {
  const plan: StoryPlan = { join: [], create: [] };
  const freshIds = new Set(fresh.map((f) => f.id));
  const byKeyword = new Map<number, Cluster[]>();
  const clustersOf = (k: number) => byKeyword.get(k) ?? byKeyword.set(k, []).get(k)!;

  // Existing mentions: one cluster per story; ungrouped ones are clusters of their own.
  const byStory = new Map<number, Cluster>();
  for (const it of existing) {
    if (freshIds.has(it.id)) continue;
    const member = { item: it, tokens: titleTokens(it.title, companies.get(it.keyword_id)), fresh: false };
    if (it.story_id !== null) {
      let c = byStory.get(it.story_id);
      if (!c) {
        c = { storyId: it.story_id, members: [] };
        byStory.set(it.story_id, c);
        clustersOf(it.keyword_id).push(c);
      }
      c.members.push(member);
    } else clustersOf(it.keyword_id).push({ storyId: null, members: [member] });
  }

  // Oldest first, so the first report of a story leads it.
  for (const it of [...fresh].sort((a, b) => a.ts - b.ts || a.id - b.id)) {
    const tokens = titleTokens(it.title, companies.get(it.keyword_id));
    const clusters = clustersOf(it.keyword_id);
    let best: Cluster | null = null;
    let bestScore = 0;
    for (const c of clusters) {
      for (const m of c.members) {
        if (Math.abs(m.item.ts - it.ts) > windowMs) continue;
        const s = similarity(tokens, m.tokens);
        if (s > bestScore) {
          bestScore = s;
          best = c;
        }
      }
    }
    const member = { item: it, tokens, fresh: true };
    if (best) best.members.push(member);
    else clusters.push({ storyId: null, members: [member] });
  }

  for (const clusters of byKeyword.values()) {
    for (const c of clusters) {
      const newOnes = c.members.filter((m) => m.fresh);
      if (!newOnes.length) continue;
      if (c.storyId !== null) {
        for (const m of newOnes) plan.join.push({ mention_id: m.item.id, story_id: c.storyId });
      } else {
        const lead = [...c.members].sort((a, b) => a.item.ts - b.item.ts || a.item.id - b.item.id)[0];
        plan.create.push({
          keyword_id: lead.item.keyword_id,
          headline: stripOutlet(lead.item.title),
          mention_ids: c.members.map((m) => m.item.id),
        });
      }
    }
  }
  return plan;
}

const tsOf = (published: string | null | undefined, fallback = Date.now()) => {
  const t = published ? Date.parse(published) : NaN;
  return Number.isFinite(t) ? t : fallback;
};

/**
 * Group newly stored mentions into stories. Returns mention id -> story id for every mention placed.
 * Looks back STORY_WINDOW_MS before the oldest new mention (at most 30 days) for stories to join.
 */
export async function groupStories(
  store: StoryStore,
  rows: Array<{ id?: number; keyword_id: number; title: string; published_at: string | null }>,
  companies: Map<number, string>,
  log?: Logger,
): Promise<Map<number, number>> {
  const placed = new Map<number, number>();
  const fresh: GroupItem[] = rows.filter((r) => typeof r.id === "number").map((r) => ({
    id: r.id!, keyword_id: r.keyword_id, title: r.title, ts: tsOf(r.published_at), story_id: null,
  }));
  if (!fresh.length) return placed;
  const oldest = Math.min(...fresh.map((f) => f.ts));
  const since = new Date(Math.max(oldest - STORY_WINDOW_MS, Date.now() - 30 * 86_400_000));
  const keywordIds = [...new Set(fresh.map((f) => f.keyword_id))];
  const existing = await store.groupingCandidates(keywordIds, since.toISOString());
  const plan = planStories(fresh, existing, companies);
  const ids = await store.applyStoryPlan(plan);
  for (const j of plan.join) placed.set(j.mention_id, j.story_id);
  plan.create.forEach((c, i) => {
    if (ids[i] !== undefined) for (const m of c.mention_ids) placed.set(m, ids[i]);
  });
  const grown = new Set(plan.join.map((j) => j.story_id)).size;
  log?.info("stories", `Grouped ${fresh.length} new mention(s): ${plan.create.length} new stor${plan.create.length === 1 ? "y" : "ies"}, ` +
    `${grown} existing stor${grown === 1 ? "y" : "ies"} reported by more sources`,
  { new_mentions: fresh.length, new_stories: plan.create.length, joined_existing: plan.join.length });
  return placed;
}

/** Group then log failures without failing the caller (a run must still finish if grouping breaks). */
export async function safeGroupStories(...args: Parameters<typeof groupStories>): Promise<Map<number, number>> {
  try {
    return await groupStories(...args);
  } catch (err) {
    args[3]?.warn("stories", "Could not group new mentions into stories; they show on their own until the next sort", errorDetails(err));
    return new Map();
  }
}
