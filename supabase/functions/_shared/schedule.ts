// When is a scheduled run due? pg_cron pings the function every 5 minutes; this decides.

export interface Schedule {
  schedule_mode: "off" | "interval" | "daily";
  interval_minutes: number;
  daily_times: string[]; // "HH:MM" in `timezone`
  timezone: string; // IANA name, e.g. "Asia/Kolkata"
  /** Daily mode only: run on these days of the week (1 = Monday … 7 = Sunday, in `timezone`); all days when empty. */
  weekdays?: number[];
}

/** How long after a daily slot a missed run is still made up (e.g. the project was paused). */
const CATCH_UP_MS = 6 * 3600_000;
/** Slack so a 5-minute cron tick does not just miss a 30-minute interval. */
const INTERVAL_SLACK_MS = 30_000;

/** Offset of `tz` from UTC at instant `at`, in ms (positive east of UTC). */
function tzOffset(at: Date, tz: string): number {
  const parts = Object.fromEntries(new Intl.DateTimeFormat("en-US", {
    timeZone: tz, hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit",
    hour: "2-digit", minute: "2-digit", second: "2-digit",
  }).formatToParts(at).map((p) => [p.type, p.value]));
  const asUtc = Date.UTC(+parts.year, +parts.month - 1, +parts.day, +parts.hour, +parts.minute, +parts.second);
  return asUtc - Math.floor(at.getTime() / 1000) * 1000;
}

/** The UTC instant of wall-clock y-m-d hh:mm in `tz` (DST-safe: the offset is re-checked at the result). */
export function zonedToUtc(y: number, m: number, d: number, hh: number, mm: number, tz: string): Date {
  const guess = Date.UTC(y, m - 1, d, hh, mm);
  let t = guess - tzOffset(new Date(guess), tz);
  t = guess - tzOffset(new Date(t), tz);
  return new Date(t);
}

/** Calendar date (y, m, d) of instant `at` in `tz`, shifted by `dayDelta` days. */
function zonedDate(at: Date, tz: string, dayDelta: number): [number, number, number] {
  const p = Object.fromEntries(new Intl.DateTimeFormat("en-US", {
    timeZone: tz, year: "numeric", month: "2-digit", day: "2-digit",
  }).formatToParts(at).map((x) => [x.type, x.value]));
  const base = new Date(Date.UTC(+p.year, +p.month - 1, +p.day + dayDelta));
  return [base.getUTCFullYear(), base.getUTCMonth() + 1, base.getUTCDate()];
}

export function validTimezone(tz: string): boolean {
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

/** Day of the week of a calendar date: 1 = Monday … 7 = Sunday. */
const isoWeekday = (y: number, m: number, d: number) => new Date(Date.UTC(y, m - 1, d)).getUTCDay() || 7;

/** Daily slots from `fromDay` to `toDay` days relative to today (in the schedule's timezone), sorted. */
function dailySlots(s: Schedule, now: Date, fromDay: number, toDay: number): Date[] {
  const tz = validTimezone(s.timezone) ? s.timezone : "UTC";
  const out: Date[] = [];
  for (let delta = fromDay; delta <= toDay; delta++) {
    const [y, m, d] = zonedDate(now, tz, delta);
    if (s.weekdays?.length && !s.weekdays.includes(isoWeekday(y, m, d))) continue;
    for (const t of s.daily_times) {
      const [hh, mm] = t.split(":").map(Number);
      if (Number.isInteger(hh) && Number.isInteger(mm)) out.push(zonedToUtc(y, m, d, hh, mm, tz));
    }
  }
  return out.sort((a, b) => a.getTime() - b.getTime());
}

export function isDue(s: Schedule, lastRunStartedAt: Date | null, now = new Date()): boolean {
  if (s.schedule_mode === "interval") {
    return !lastRunStartedAt || now.getTime() - lastRunStartedAt.getTime() >= s.interval_minutes * 60_000 - INTERVAL_SLACK_MS;
  }
  if (s.schedule_mode === "daily") {
    // The latest slot that has passed (within the catch-up window) and has no run since it.
    const passed = dailySlots(s, now, -1, 0).filter((t) => t <= now && now.getTime() - t.getTime() <= CATCH_UP_MS);
    const latest = passed.at(-1);
    return Boolean(latest && (!lastRunStartedAt || lastRunStartedAt < latest));
  }
  return false;
}

export function nextRunAt(s: Schedule, lastRunStartedAt: Date | null, now = new Date()): Date | null {
  if (s.schedule_mode === "interval") {
    if (!lastRunStartedAt) return now;
    const next = new Date(lastRunStartedAt.getTime() + s.interval_minutes * 60_000);
    return next < now ? now : next;
  }
  if (s.schedule_mode === "daily") {
    if (isDue(s, lastRunStartedAt, now)) return now;
    return dailySlots(s, now, 0, 7).find((t) => t > now) ?? null;
  }
  return null;
}
