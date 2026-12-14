// Watchlist briefs and weekday schedules. Run with: npm test
import assert from "node:assert/strict";
import { test } from "node:test";

import { briefInput, briefRequest, buildBriefEmail, parseBrief, periodLabel, writeBrief } from "../supabase/functions/_shared/brief.ts";
import type { StoryInfo } from "../supabase/functions/_shared/email.ts";
import type { MentionRow } from "../supabase/functions/_shared/runner.ts";
import { isDue, nextRunAt, type Schedule } from "../supabase/functions/_shared/schedule.ts";
import type { ClaudeReply } from "../supabase/functions/_shared/triage.ts";

// ---------------------------------------------------------------- weekday schedules
const weekly = (weekdays: number[], time = "08:00", timezone = "UTC"): Schedule =>
  ({ schedule_mode: "daily", interval_minutes: 1440, daily_times: [time], timezone, weekdays });

test("a weekday schedule is due only on its days", () => {
  // 2026-12-14 is a Monday.
  const mon = new Date("2026-12-14T08:03:00Z"), tue = new Date("2026-12-15T08:03:00Z");
  assert.equal(isDue(weekly([1]), null, mon), true);
  assert.equal(isDue(weekly([1]), null, tue), false);
  assert.equal(isDue(weekly([1]), new Date("2026-12-14T08:01:00Z"), mon), false, "already tried after the slot");
  assert.equal(isDue(weekly([2, 5]), null, tue), true);
  assert.equal(isDue({ ...weekly([]), weekdays: [] }, null, tue), true, "no weekdays: every day");
});

test("weekdays are judged in the schedule's time zone", () => {
  // Asia/Kolkata is UTC+5:30: 02:32 UTC on Monday is 08:02 on Monday there, but only 02:32 in UTC.
  const at = new Date("2026-12-14T02:32:00Z");
  assert.equal(isDue(weekly([1], "08:00", "Asia/Kolkata"), null, at), true);
  assert.equal(isDue(weekly([1], "08:00", "UTC"), null, at), false);
});

test("nextRunAt finds a weekly slot up to 7 days ahead", () => {
  const tue = new Date("2026-12-15T09:00:00Z");
  assert.equal(nextRunAt(weekly([1]), new Date("2026-12-14T08:00:00Z"), tue)?.toISOString(), "2026-12-21T08:00:00.000Z");
  assert.equal(nextRunAt(weekly([3]), null, tue)?.toISOString(), "2026-12-16T08:00:00.000Z");
});

// ---------------------------------------------------------------- brief
let next = 1;
function row(keyword_id: number, story_id: number | null, title: string, source_name = "Reuters", extra: Partial<MentionRow> = {}): MentionRow {
  const id = next++;
  return {
    id, keyword_id, source: "google_news", source_name, title, url: `https://news.example/${id}`, snippet: `Snippet ${id}`, author: "",
    published_at: "2026-12-10T10:00:00Z", sentiment: 0, sentiment_label: "neutral", dedupe_key: String(id), matched: ["acquisition"], story_id, ...extra,
  };
}
const deal = (extra: Partial<StoryInfo> = {}): StoryInfo => ({
  relevant: true, deal_type: "acquisition", stage: "announced", amount: "$3.5 billion", counterparty: "Tricon", summary: "Blackstone agreed to buy Tricon.", ...extra,
});
const companies = new Map([[1, "Blackstone"], [2, "Prologis"]]);

function sample() {
  const rows = [
    row(2, 20, "Prologis mentioned in REIT roundup"),                 // unsorted story
    row(1, 10, "Blackstone to buy Tricon"), row(1, 10, "Blackstone-Tricon deal", "Bloomberg"), // deal, 2 outlets
    row(2, 30, "Prologis raises $1bn green bond"),                    // deal, 1 outlet
    row(1, 40, "Blackstone in top landlords list"),                   // set aside
  ];
  const stories = new Map<number, StoryInfo>([
    [10, deal()],
    [20, { relevant: null, deal_type: "", stage: "", amount: "", counterparty: "", summary: "" }],
    [30, deal({ deal_type: "debt_financing", stage: "completed", amount: "$1bn", counterparty: "", summary: "Prologis sold a green bond." })],
    [40, deal({ relevant: false, deal_type: "none", summary: "Only a list." })],
  ]);
  return briefInput({ listName: "Core REITs", periodLabel: "7 Dec – 14 Dec 2026", rows, companies, stories });
}

test("briefInput orders deals first, by outlets, and only counts stories set aside", () => {
  const { input, entries } = sample();
  assert.deepEqual(entries.map((e) => e.lead.title), ["Blackstone to buy Tricon", "Prologis raises $1bn green bond", "Prologis mentioned in REIT roundup"]);
  assert.deepEqual(input.counts, { stories: 3, deals: 2, setAside: 1, unsorted: 1 });
  assert.deepEqual(input.stories.map((s) => [s.ref, s.company, s.outlets]), [[1, "Blackstone", 2], [2, "Prologis", 1], [3, "Prologis", 1]]);
  assert.equal(input.stories[0].deal, "Acquisition · announced · $3.5 billion · with Tricon");
  assert.equal(input.stories[2].deal, "not sorted yet");
});

test("briefRequest asks for schema-checked JSON and warns that story text is untrusted", () => {
  const req = briefRequest(sample().input);
  assert.equal(req.model, "claude-opus-5-5");
  const out = req.output_config as { format: { type: string; schema: { required: string[] } } };
  assert.equal(out.format.type, "json_schema");
  assert.deepEqual(out.format.schema.required, ["headline", "overview", "key_deals", "themes", "watch"]);
  assert.match(String(req.system), /untrusted/);
  const msg = (req.messages as Array<{ content: string }>)[0].content;
  assert.match(msg, /<facts>[\s\S]*"set_aside_as_not_deals": 1[\s\S]*<\/facts>/);
  assert.match(msg, /<stories>[\s\S]*"ref": 3[\s\S]*<\/stories>/);
});

const reply = (body: unknown, stop_reason = "end_turn"): ClaudeReply =>
  ({ model: "claude-opus-5-5", stop_reason, content: [{ type: "text", text: JSON.stringify(body) }] });

test("parseBrief keeps valid refs once and reports bad answers", () => {
  const { brief, error } = parseBrief(reply({
    headline: "Blackstone agrees $3.5bn Tricon deal", overview: "Two deals this week.",
    key_deals: [{ ref: 1, why: "Largest deal." }, { ref: 1, why: "dup" }, { ref: 9, why: "out of range" }, { ref: 2, why: "Debt." }],
    themes: ["Debt raising", "", "a", "b", "c"], watch: [],
  }), 3);
  assert.equal(error, undefined);
  assert.deepEqual(brief!.key_deals, [{ ref: 1, why: "Largest deal." }, { ref: 2, why: "Debt." }]);
  assert.equal(brief!.themes.length, 3);
  assert.match(parseBrief({ stop_reason: "refusal", content: [] }, 3).error!, /declined/);
  assert.match(parseBrief(reply({}, "max_tokens"), 3).error!, /cut off/);
  assert.match(parseBrief({ stop_reason: "end_turn", content: [{ type: "text", text: "nope" }] }, 3).error!, /not valid JSON/);
  assert.match(parseBrief(reply({ headline: "", overview: "", key_deals: [], themes: [], watch: [] }), 3).error!, /empty/);
});

test("writeBrief: no Claude, nothing to write, and failures never throw", async () => {
  const { input } = sample();
  assert.match((await writeBrief(undefined, input, 1000)).error!, /AI is off/);
  assert.deepEqual(await writeBrief(async () => { throw new Error("boom"); }, { ...input, stories: [] }, 1000), {});
  assert.equal((await writeBrief(async () => { throw new Error("overloaded"); }, input, 1000)).error, "overloaded");
  const ok = await writeBrief(async () => reply({ headline: "H", overview: "O", key_deals: [{ ref: 2, why: "W" }], themes: [], watch: [] }), input, 1000);
  assert.equal(ok.brief?.key_deals[0].ref, 2);
});

test("buildBriefEmail with Claude's brief: key deals, other stories, escaped text", () => {
  const { input, entries } = sample();
  const mail = buildBriefEmail({
    input, entries, companies, appUrl: "https://forecaster.example",
    brief: { headline: "Blackstone <agrees> Tricon deal", overview: "Two deals.", key_deals: [{ ref: 2, why: "Green bond." }], themes: ["Debt"], watch: [] },
  });
  assert.equal(mail.subject, "Core REITs brief: Blackstone <agrees> Tricon deal");
  assert.match(mail.html, /Blackstone &lt;agrees&gt; Tricon deal/);
  assert.match(mail.html, /Roboto Slab/);
  assert.match(mail.text, /KEY DEALS\n- Debt financing · completed · \$1bn: Prologis raises \$1bn green bond\n  Green bond\./);
  assert.match(mail.text, /OTHER STORIES\n- Blackstone: Blackstone to buy Tricon/);
  assert.match(mail.text, /THEMES\n- Debt/);
  assert.doesNotMatch(mail.text, /WORTH WATCHING/);
  assert.match(mail.text, /3 stories · 2 deals · 1 not sorted yet · 1 set aside as not deals/);
  assert.match(mail.text, /Written by Claude/);
});

test("buildBriefEmail without Claude still lists deals and says why the summary is missing", () => {
  const { input, entries } = sample();
  const mail = buildBriefEmail({ input, entries, companies, aiError: "AI is off (no ANTHROPIC_API_KEY)" });
  assert.equal(mail.subject, "Core REITs brief: 2 deal stories this period");
  assert.match(mail.text, /summary isn't included this time \(AI is off/);
  assert.match(mail.text, /KEY DEALS\n- Acquisition[^\n]*Blackstone to buy Tricon\n  Blackstone agreed to buy Tricon\./);
  assert.doesNotMatch(mail.text, /Written by Claude/);

  const quiet = briefInput({ listName: "Core REITs", periodLabel: "p", rows: [], companies });
  const empty = buildBriefEmail({ ...quiet, companies });
  assert.equal(empty.subject, "Core REITs brief: A quiet period: no new stories");
  assert.doesNotMatch(empty.text, /isn't included/);
});

test("periodLabel uses the time zone and falls back to UTC", () => {
  const from = new Date("2026-12-07T20:00:00Z"), to = new Date("2026-12-14T20:00:00Z");
  assert.equal(periodLabel(from, to, "UTC"), "7 Dec – 14 Dec 2026");
  assert.equal(periodLabel(from, to, "Asia/Kolkata"), "8 Dec – 15 Dec 2026");
  assert.equal(periodLabel(from, to, "Not/AZone"), "7 Dec – 14 Dec 2026");
});
