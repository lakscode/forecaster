// Watchlist email digests: a 2-3 line summary, then each new story's headline linked to the article.
// Sent through Microsoft 365 (Microsoft Graph sendMail, app-only client credentials).
import type { Ctx } from "./collectors.ts";
import { BY_KEY } from "./collectors.ts";
import type { MentionRow } from "./runner.ts";
import { DEAL_LABELS } from "./triage.ts";

export interface Digest {
  subject: string;
  html: string;
  text: string;
}

const MAX_STORIES = 60;
const MAX_ALSO = 5;

/** A story's grouping and Claude's verdict, as the digest needs them (public.stories). */
export interface StoryInfo {
  relevant: boolean | null;
  deal_type: string;
  stage: string;
  amount: string;
  counterparty: string;
  summary: string;
}

/** One story in the digest: its first report (lead) and every outlet that carried it. */
export interface DigestEntry {
  lead: MentionRow;
  rows: MentionRow[];
  story?: StoryInfo;
}

const esc = (s: string) =>
  s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;
const sourceLabel = (row: MentionRow) => row.source_name || BY_KEY.get(row.source)?.label || row.source;
const byDate = (a: MentionRow, b: MentionRow) => (a.published_at ?? "").localeCompare(b.published_at ?? "");

function tally<T>(items: T[], key: (t: T) => string[]): Array<[string, number]> {
  const m = new Map<string, number>();
  for (const it of items) for (const k of key(it)) if (k) m.set(k, (m.get(k) ?? 0) + 1);
  return [...m].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
}
const top = (pairs: Array<[string, number]>, n: number) => pairs.slice(0, n).map(([k, v]) => `${k} (${v})`).join(", ");

/**
 * Group rows into stories (rows without a story stand alone) and split off the stories Claude set aside as
 * not about a deal. Stories Claude hasn't sorted yet are kept.
 */
export function digestEntries(rows: MentionRow[], stories?: Map<number, StoryInfo>): { shown: DigestEntry[]; setAside: DigestEntry[] } {
  const groups = new Map<string, MentionRow[]>();
  rows.forEach((r, i) => {
    const key = r.story_id != null ? `s${r.story_id}` : `r${i}`;
    (groups.get(key) ?? groups.set(key, []).get(key)!).push(r);
  });
  const shown: DigestEntry[] = [];
  const setAside: DigestEntry[] = [];
  for (const rs of groups.values()) {
    const sorted = [...rs].sort(byDate);
    const story = rs[0].story_id != null ? stories?.get(rs[0].story_id) : undefined;
    const entry: DigestEntry = { lead: sorted[0], rows: sorted, ...(story ? { story } : {}) };
    (story?.relevant === false ? setAside : shown).push(entry);
  }
  return { shown, setAside };
}

const entryKeywords = (e: DigestEntry) => [...new Set(e.rows.flatMap((r) => r.matched ?? []))];

/** Built-in summary: what was found, who was covered most, which keywords, and the deals (or the tone). */
export function summaryLines(listName: string, rows: MentionRow[], companies: Map<number, string>, stories?: Map<number, StoryInfo>): string[] {
  const { shown, setAside } = digestEntries(rows, stories);
  if (!shown.length) {
    return [setAside.length
      ? `No new deal stories for ${listName}: Claude set aside ${plural(setAside.length, "story", "stories")} that only mention your companies in passing.`
      : `No stories for ${listName} matched your companies and keywords in this period.`];
  }
  const company = (e: DigestEntry) => [companies.get(e.lead.keyword_id) ?? ""];
  const byCompany = tally(shown, company);
  const byKeyword = tally(shown, entryKeywords);
  const outlets = new Set(shown.flatMap((e) => e.rows.map(sourceLabel))).size;
  const lines = [
    `${plural(shown.length, "new story", "new stories")} for ${listName} from ${plural(outlets, "source", "sources")}, ` +
      `covering ${plural(byCompany.length, "company", "companies")}.`,
    `Most covered: ${top(byCompany, 3)}.${byKeyword.length ? ` Top keywords: ${top(byKeyword, 3)}.` : ""}`,
  ];
  const sorted = shown.filter((e) => e.story?.relevant);
  if (sorted.length || setAside.length) {
    const kinds = tally(sorted, (e) => [DEAL_LABELS[e.story!.deal_type] ?? "Other deal"]);
    lines.push([
      sorted.length ? `Deals: ${top(kinds, 4)}.` : "",
      setAside.length ? `Claude set aside ${plural(setAside.length, "story", "stories")} as not about a deal.` : "",
    ].filter(Boolean).join(" "));
  } else {
    const all = shown.flatMap((e) => e.rows);
    const pos = all.filter((r) => r.sentiment_label === "positive").length;
    const neg = all.filter((r) => r.sentiment_label === "negative").length;
    if (pos || neg) lines.push(`Tone: ${pos} positive, ${neg} negative, ${all.length - pos - neg} neutral.`);
  }
  return lines;
}

/** A company's activity this week against its usual week (company_activity()). */
export interface Activity {
  term: string;
  this_week: number;
  usual_week: number;
  level: string;
}

const about = (n: number) => (n < 1 ? "under 1" : `about ${Math.round(n)}`);

/** "Busier than usual: Blackstone (6 stories this week, usually about 1)." or "" when no company stands out. */
export function activityLine(activity: Activity[] = []): string {
  const busy = activity.filter((a) => a.level === "spike" || a.level === "up")
    .sort((a, b) => (b.this_week + 1) / (Number(b.usual_week) + 1) - (a.this_week + 1) / (Number(a.usual_week) + 1));
  if (!busy.length) return "";
  const shown = busy.slice(0, 5).map((a) =>
    `${a.term} (${plural(a.this_week, "story", "stories")} this week, usually ${about(Number(a.usual_week))})`);
  return `Busier than usual: ${shown.join("; ")}${busy.length > 5 ? `; and ${busy.length - 5} more` : ""}.`;
}

/** "Acquisition · announced · $2.1 billion · with Acme" for a story Claude sorted as a deal. */
export function dealLine(story?: StoryInfo): string {
  if (!story?.relevant) return "";
  return [
    DEAL_LABELS[story.deal_type] ?? "Other deal",
    story.stage && story.stage !== "unknown" ? story.stage : "",
    story.amount,
    story.counterparty ? `with ${story.counterparty}` : "",
  ].filter(Boolean).join(" · ");
}

export function buildDigest(opts: {
  listName: string;
  rows: MentionRow[];
  companies: Map<number, string>;
  /** Story grouping and Claude's verdicts by story id; without it every row is its own story. */
  stories?: Map<number, StoryInfo>;
  /** The list's companies' activity; those busier than usual are named in the summary. */
  activity?: Activity[];
  appUrl?: string;
  when?: Date;
}): Digest {
  const { listName, rows, companies, stories, appUrl } = opts;
  const busy = activityLine(opts.activity);
  const lines = [...summaryLines(listName, rows, companies, stories), ...(busy ? [busy] : [])];
  const { shown, setAside } = digestEntries(rows, stories);
  const companyOf = (e: DigestEntry) => companies.get(e.lead.keyword_id) ?? "";
  const byCompany = tally(shown, (e) => [companyOf(e)]).map(([c]) => c);
  const subject = !shown.length ? `${listName}: no new ${setAside.length ? "deal " : ""}stories` : `${listName}: ${plural(shown.length, "new story", "new stories")}` +
    (byCompany.length ? ` (${byCompany.slice(0, 3).join(", ")}${byCompany.length > 3 ? ", …" : ""})` : "");

  // Deals first, then the rest; newest first within each; companies in order of coverage.
  const sorted = [...shown].sort((a, b) =>
    Number(Boolean(b.story?.relevant)) - Number(Boolean(a.story?.relevant)) || byDate(b.lead, a.lead));
  const list = sorted.slice(0, MAX_STORIES);
  const groups = byCompany.map((c) => [c, list.filter((e) => companyOf(e) === c)] as const).filter(([, es]) => es.length);
  const date = (r: MentionRow) => (r.published_at ? new Date(r.published_at).toUTCString().slice(5, 16) : "");
  const more = shown.length - list.length;
  const also = (e: DigestEntry) => e.rows.slice(1, 1 + MAX_ALSO);
  const alsoMore = (e: DigestEntry) => Math.max(0, e.rows.length - 1 - MAX_ALSO);
  const asideNote = setAside.length
    ? `Claude set aside ${plural(setAside.length, "story", "stories")} as not about a deal; ${setAside.length === 1 ? "it is" : "they are"} still in the dashboard.`
    : "";

  const text = [
    ...lines, "",
    ...groups.flatMap(([c, es]) => [
      c.toUpperCase(),
      ...es.map((e) => [
        `- ${e.lead.title}`,
        ...(dealLine(e.story) ? [`  ${dealLine(e.story)}`] : []),
        ...(e.story?.relevant && e.story.summary ? [`  ${e.story.summary}`] : []),
        `  ${e.lead.url}`,
        `  ${[sourceLabel(e.lead), date(e.lead), entryKeywords(e).join(", ")].filter(Boolean).join(" · ")}`,
        ...(e.rows.length > 1 ? [`  Also reported by: ${also(e).map((r) => `${sourceLabel(r)} ${r.url}`).join(", ")}${alsoMore(e) ? ` and ${alsoMore(e)} more` : ""}`] : []),
      ].join("\n")),
      "",
    ]),
    ...(more > 0 ? [`…and ${more} more in the dashboard.`] : []),
    ...(asideNote ? [asideNote] : []),
    ...(appUrl ? [`Open REstack Forecaster: ${appUrl}`] : []),
  ].join("\n");

  const font = "font-family:'Roboto Slab',Georgia,serif";
  const html = `<!DOCTYPE html><html><body style="margin:0;padding:0;background:#f5f6f8">
<div style="max-width:680px;margin:0 auto;padding:24px;${font};color:#191919">
  <div style="border-bottom:3px solid #00674f;padding-bottom:10px;margin-bottom:16px">
    <span style="color:#00674f;font-weight:700;font-size:18px">REstack</span>
    <span style="color:#666;font-size:16px"> Forecaster</span>
    <div style="font-size:20px;font-weight:600;margin-top:6px">${esc(listName)}</div>
  </div>
  <div style="background:#fff;border:1px solid #e3e5e9;border-radius:8px;padding:14px 16px;margin-bottom:18px;font-size:14px;line-height:1.5">
    ${lines.map((l) => `<div>${esc(l)}</div>`).join("")}
  </div>
  ${groups.map(([c, es]) => `
  <h3 style="font-size:15px;margin:18px 0 6px;color:#00674f">${esc(c)}</h3>
  ${es.map((e) => `
  <div style="background:#fff;border:1px solid #e3e5e9;border-radius:8px;padding:10px 14px;margin-bottom:8px">
    ${dealLine(e.story) ? `<div style="font-size:12px;font-weight:600;color:#00674f;margin-bottom:3px">${esc(dealLine(e.story))}</div>` : ""}
    <a href="${esc(e.lead.url)}" style="color:#1757ac;font-weight:600;font-size:14px;text-decoration:none">${esc(e.lead.title)}</a>
    ${e.story?.relevant && e.story.summary ? `<div style="font-size:13px;color:#333;margin-top:4px">${esc(e.story.summary)}</div>` : ""}
    <div style="color:#666;font-size:12px;margin-top:4px">${esc([sourceLabel(e.lead), date(e.lead)].filter(Boolean).join(" · "))}${
      entryKeywords(e).length ? ` · <b>${esc(entryKeywords(e).join(", "))}</b>` : ""}</div>
    ${e.rows.length > 1 ? `<div style="color:#666;font-size:12px;margin-top:4px">Also reported by ${also(e).map((r) =>
      `<a href="${esc(r.url)}" style="color:#1757ac">${esc(sourceLabel(r))}</a>`).join(", ")}${alsoMore(e) ? ` and ${alsoMore(e)} more` : ""}</div>` : ""}
  </div>`).join("")}`).join("")}
  ${more > 0 ? `<p style="font-size:13px;color:#666">…and ${more} more in the dashboard.</p>` : ""}
  ${asideNote ? `<p style="font-size:13px;color:#666">${esc(asideNote)}</p>` : ""}
  <p style="font-size:12px;color:#666;margin-top:22px">${appUrl
    ? `<a href="${esc(appUrl)}" style="color:#1757ac">Open REstack Forecaster</a> · `
    : ""}You receive this because you are a recipient of the "${esc(listName)}" watchlist.</p>
</div></body></html>`;

  return { subject, html, text };
}

// ---------------------------------------------------------------- Microsoft 365 (Graph)
export const M365_SECRETS = ["M365_TENANT_ID", "M365_CLIENT_ID", "M365_CLIENT_SECRET", "M365_SENDER"] as const;

export function emailConfig(env: Record<string, string | undefined>) {
  const missing = M365_SECRETS.filter((k) => !env[k]);
  return { configured: missing.length === 0, missing: [...missing], sender: env.M365_SENDER ?? "" };
}

let token: { value: string; expires: number; key: string } | null = null;

async function graphToken(ctx: Ctx): Promise<string> {
  const env = ctx.env;
  const key = `${env.M365_TENANT_ID}|${env.M365_CLIENT_ID}|${env.M365_CLIENT_SECRET}`; // new settings: new token
  if (token && token.key === key && token.expires > Date.now() + 60_000) return token.value;
  const res = await ctx.fetch(`https://login.microsoftonline.com/${encodeURIComponent(env.M365_TENANT_ID!)}/oauth2/v2.0/token`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      client_id: env.M365_CLIENT_ID!, client_secret: env.M365_CLIENT_SECRET!,
      scope: "https://graph.microsoft.com/.default", grant_type: "client_credentials",
    }),
    signal: AbortSignal.timeout(20_000),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || !data.access_token) {
    throw new Error(`Microsoft sign-in failed (HTTP ${res.status}): ${data.error_description ?? data.error ?? "no token"}`.slice(0, 300));
  }
  token = { value: data.access_token, expires: Date.now() + (Number(data.expires_in) || 3600) * 1000, key };
  return token.value;
}

/** Send one email from M365_SENDER to the recipients (one message, all on To). */
export async function sendMail(ctx: Ctx, to: string[], digest: Digest): Promise<void> {
  const cfg = emailConfig(ctx.env);
  if (!cfg.configured) throw new Error(`Email is not set up: missing ${cfg.missing.join(", ")}`);
  const res = await ctx.fetch(`https://graph.microsoft.com/v1.0/users/${encodeURIComponent(cfg.sender)}/sendMail`, {
    method: "POST",
    headers: { Authorization: `Bearer ${await graphToken(ctx)}`, "Content-Type": "application/json" },
    body: JSON.stringify({
      message: {
        subject: digest.subject,
        body: { contentType: "HTML", content: digest.html },
        toRecipients: to.map((address) => ({ emailAddress: { address } })),
      },
      saveToSentItems: false,
    }),
    signal: AbortSignal.timeout(30_000),
  });
  if (res.status !== 202 && !res.ok) {
    const body = await res.json().catch(() => ({}));
    if (res.status === 401) token = null;
    throw new Error(`Microsoft Graph sendMail failed (HTTP ${res.status}): ${body?.error?.message ?? res.statusText}`.slice(0, 300));
  }
}
