// Pure helpers for editing an EventDraft's time fields + recurrence. OWNER: events agent.
import { addDays, addMinutes, differenceInCalendarDays, differenceInMinutes, format, parseISO, startOfDay } from "date-fns";
import { fromDateKey, toDateKey } from "../../lib/dates";
import type { EventDraft } from "../../lib/types";

type Times = Pick<EventDraft, "start" | "end" | "allDay">;

// ---------------- zone-aware wall clock ----------------
// Timed drafts are edited in the draft's own time zone (like Google Calendar): the pills show wall-clock
// times in `tz`, and edits are interpreted in `tz`. start/end stay RFC3339 instants, written with `tz`'s offset.

/** A wall-clock reading in some zone. `mo` is 0-based (like Date#getMonth). */
export type Wall = { y: number; mo: number; d: number; h: number; mi: number };

const fmtCache = new Map<string, Intl.DateTimeFormat>();
function zoneFmt(tz: string): Intl.DateTimeFormat {
  let f = fmtCache.get(tz);
  if (!f) {
    f = new Intl.DateTimeFormat("en-US", {
      timeZone: tz, hourCycle: "h23", year: "numeric", month: "numeric", day: "numeric", hour: "numeric", minute: "numeric",
    });
    fmtCache.set(tz, f);
  }
  return f;
}

/** `tz` if the runtime knows it, else the Mac's zone (so a bad zone string can't break the composer). */
export function safeTz(tz: string | null | undefined): string {
  if (!tz) return LOCAL_TZ;
  try { zoneFmt(tz); return tz; } catch { return LOCAL_TZ; }
}

/** Wall-clock fields of `instant` in `tz`. */
export function wallParts(instant: Date, tz: string): Wall {
  const p: Record<string, number> = {};
  for (const part of zoneFmt(tz).formatToParts(instant)) if (part.type !== "literal") p[part.type] = Number(part.value);
  return { y: p.year, mo: p.month - 1, d: p.day, h: p.hour % 24, mi: p.minute };
}

/** Offset of `tz` from UTC at `instant`, in minutes (Tokyo → 540). */
export function tzOffsetMinutes(instant: Date, tz: string): number {
  const w = wallParts(instant, tz);
  const asUtc = Date.UTC(w.y, w.mo, w.d, w.h, w.mi);
  return Math.round((asUtc - Math.floor(instant.getTime() / 60000) * 60000) / 60000);
}

/** The instant at which the wall clock in `tz` reads `w` (minutes may overflow into later days).
 *  In a DST gap the result lands just after the gap; in an overlap, the earlier reading wins. */
export function zonedToInstant(w: Wall, tz: string): Date {
  const guess = Date.UTC(w.y, w.mo, w.d, w.h, w.mi); // the wall reading, as if it were UTC
  const DAY = 864e5;
  const offs = new Set([guess - DAY, guess, guess + DAY].map((t) => tzOffsetMinutes(new Date(t), tz)));
  const cands = [...offs].map((o) => guess - o * 60000);
  const exact = cands.filter((t) => t + tzOffsetMinutes(new Date(t), tz) * 60000 === guess);
  return new Date(exact.length ? Math.min(...exact) : Math.max(...cands));
}

const pad = (n: number) => String(n).padStart(2, "0");

/** RFC3339 for `instant`, written as `tz`'s wall time plus `tz`'s offset ("2026-12-01T09:00:00+09:00"). */
export function toRfc3339InZone(instant: Date, tz: string): string {
  const w = wallParts(instant, tz);
  const off = tzOffsetMinutes(instant, tz);
  const sign = off < 0 ? "-" : "+";
  const a = Math.abs(off);
  return `${w.y}-${pad(w.mo + 1)}-${pad(w.d)}T${pad(w.h)}:${pad(w.mi)}:00${sign}${pad(Math.floor(a / 60))}:${pad(a % 60)}`;
}

/** The calendar day of `instant` in `tz`, as a local-midnight Date (for date pickers / day formatting). */
export function wallDay(instant: Date, tz: string): Date {
  const w = wallParts(instant, tz);
  return new Date(w.y, w.mo, w.d);
}

/** Minutes after midnight of `instant`'s wall clock in `tz`. */
export const wallMinutes = (instant: Date, tz: string) => { const w = wallParts(instant, tz); return w.h * 60 + w.mi; };

/** A Date that only exists to format a time of day (DST-free reference day, so labels never shift). */
export const timeOfDay = (mins: number) => new Date(2000, 0, 1, 0, mins);

const atDay = (day: Date, mins: number, tz: string) =>
  zonedToInstant({ y: day.getFullYear(), mo: day.getMonth(), d: day.getDate(), h: 0, mi: mins }, tz);

// ---------------- draft edits ----------------

/** Start/end instants. All-day: local midnights, end is the exclusive day. */
export function draftBounds(d: Times): { start: Date; end: Date } {
  return { start: parseISO(d.start), end: parseISO(d.end) };
}

/** First day covered, as a local-midnight Date: the wall day in `tz` for timed drafts. */
export function firstDay(d: Times, tz: string): Date {
  const { start } = draftBounds(d);
  return d.allDay ? startOfDay(start) : wallDay(start, tz);
}

/** Last day covered (inclusive) — for all-day: end-1 day; timed: wall day (in `tz`) of end-1ms. */
export function lastDay(d: Times, tz: string): Date {
  const { start, end } = draftBounds(d);
  const first = firstDay(d, tz);
  const last = d.allDay ? startOfDay(addDays(end, -1)) : wallDay(new Date(Math.max(start.getTime(), end.getTime() - 1)), tz);
  return last < first ? first : last;
}

/** Move the event to another day, keeping its wall time-of-day in `tz` and its duration. */
export function withDate(d: Times, day: Date, tz: string): Pick<EventDraft, "start" | "end"> {
  const { start, end } = draftBounds(d);
  if (d.allDay) {
    const span = Math.max(1, differenceInCalendarDays(end, start));
    return { start: toDateKey(day), end: toDateKey(addDays(day, span)) };
  }
  const dur = Math.max(15, differenceInMinutes(end, start));
  const ns = atDay(day, wallMinutes(start, tz), tz);
  return { start: toRfc3339InZone(ns, tz), end: toRfc3339InZone(addMinutes(ns, dur), tz) };
}

/** Change the start time (wall minutes after midnight in `tz` of the start day), keeping the duration. */
export function withStartMinutes(d: Times, mins: number, tz: string): Pick<EventDraft, "start" | "end"> {
  const { start, end } = draftBounds(d);
  const dur = Math.max(15, differenceInMinutes(end, start));
  const ns = atDay(wallDay(start, tz), mins, tz);
  return { start: toRfc3339InZone(ns, tz), end: toRfc3339InZone(addMinutes(ns, dur), tz) };
}

/** Set duration (end = start + mins). Always > 0. */
export function withDuration(d: Times, mins: number, tz: string): Pick<EventDraft, "end"> {
  const { start } = draftBounds(d);
  return { end: toRfc3339InZone(addMinutes(start, Math.max(15, mins)), tz) };
}

/** All-day: set the inclusive last day (auto-fixes to ≥ start). */
export function withLastDay(d: Times, day: Date): Pick<EventDraft, "end"> {
  const { start } = draftBounds(d);
  const last = day < start ? start : day;
  return { end: toDateKey(addDays(startOfDay(last), 1)) };
}

/** Toggle all-day. `memory` holds the last timed range (wall minutes in `tz`) so toggling back restores it. */
export function withAllDay(d: Times, on: boolean, memory: { startMin: number; dur: number } | null, tz: string): Pick<EventDraft, "start" | "end" | "allDay"> {
  if (on === d.allDay) return { start: d.start, end: d.end, allDay: d.allDay };
  if (on) {
    return { allDay: true, start: toDateKey(firstDay(d, tz)), end: toDateKey(addDays(lastDay(d, tz), 1)) };
  }
  const day = fromDateKey(d.start.slice(0, 10));
  const startMin = memory?.startMin ?? 9 * 60;
  const dur = memory?.dur ?? 60;
  const ns = atDay(day, startMin, tz);
  return { allDay: false, start: toRfc3339InZone(ns, tz), end: toRfc3339InZone(addMinutes(ns, dur), tz) };
}

/** Ensures end > start (auto-fix). Returns a patch or null if already valid. */
export function fixRange(d: Times, tz: string): Pick<EventDraft, "end"> | null {
  const { start, end } = draftBounds(d);
  if (end > start) return null;
  return d.allDay ? { end: toDateKey(addDays(start, 1)) } : { end: toRfc3339InZone(addMinutes(start, 30), tz) };
}

/** Switch the draft's zone keeping the wall-clock times shown (9:00 local → 9:00 Tokyo), like Google Calendar. */
export function withTimeZone(d: Times, from: string, to: string): Pick<EventDraft, "start" | "end" | "timeZone"> {
  if (d.allDay) return { start: d.start, end: d.end, timeZone: to };
  const { start, end } = draftBounds(d);
  const dur = differenceInMinutes(end, start);
  const ns = zonedToInstant(wallParts(start, from), to);
  return { timeZone: to, start: toRfc3339InZone(ns, to), end: toRfc3339InZone(addMinutes(ns, dur), to) };
}

export const fmtPillDate = (d: Date, now = new Date()) =>
  format(d, d.getFullYear() === now.getFullYear() ? "EEE, MMM d" : "EEE, MMM d, yyyy");

// ---------------- recurrence ----------------
const CODES = ["SU", "MO", "TU", "WE", "TH", "FR", "SA"];
export type RepeatKey = "none" | "daily" | "weekly" | "weekdays" | "monthly" | "yearly" | "custom";

export function repeatOptions(start: Date): { key: Exclude<RepeatKey, "custom">; label: string; rule: string | null }[] {
  return [
    { key: "none", label: "Does not repeat", rule: null },
    { key: "daily", label: "Daily", rule: "RRULE:FREQ=DAILY" },
    { key: "weekly", label: `Weekly on ${format(start, "EEEE")}`, rule: `RRULE:FREQ=WEEKLY;BYDAY=${CODES[start.getDay()]}` },
    { key: "weekdays", label: "Every weekday (Mon – Fri)", rule: "RRULE:FREQ=WEEKLY;BYDAY=MO,TU,WE,TH,FR" },
    { key: "monthly", label: `Monthly on day ${start.getDate()}`, rule: `RRULE:FREQ=MONTHLY;BYMONTHDAY=${start.getDate()}` },
    { key: "yearly", label: `Annually on ${format(start, "MMM d")}`, rule: "RRULE:FREQ=YEARLY" },
  ];
}

const rruleLine = (rec: string[] | undefined) => (rec ?? []).find((r) => r.toUpperCase().startsWith("RRULE:")) ?? null;
const norm = (r: string) => r.toUpperCase().replace(/;INTERVAL=1(?=;|$)/, "").split(";").sort().join(";");

export function currentRepeat(rec: string[] | undefined, start: Date): RepeatKey {
  const line = rruleLine(rec);
  if (!line) return "none";
  const hit = repeatOptions(start).find((o) => o.rule && norm(o.rule) === norm(line));
  return hit?.key ?? "custom";
}

/** Replace the RRULE line (keeps EXDATE/RDATE lines); null rule → remove. */
export function withRule(rec: string[] | undefined, rule: string | null): string[] {
  const rest = (rec ?? []).filter((r) => !r.toUpperCase().startsWith("RRULE:"));
  return rule ? [rule, ...rest] : rest;
}

// ---------------- time zones ----------------
export const LOCAL_TZ = Intl.DateTimeFormat().resolvedOptions().timeZone;
export const COMMON_ZONES = [
  "America/Los_Angeles", "America/Denver", "America/Chicago", "America/New_York", "America/Sao_Paulo",
  "Europe/London", "Europe/Paris", "Europe/Berlin", "Africa/Cairo", "Asia/Dubai", "Asia/Kolkata",
  "Asia/Singapore", "Asia/Tokyo", "Australia/Sydney", "Pacific/Auckland", "UTC",
];

export function tzOffsetLabel(tz: string, at: Date): string {
  try {
    const part = new Intl.DateTimeFormat("en-US", { timeZone: tz, timeZoneName: "shortOffset" })
      .formatToParts(at).find((p) => p.type === "timeZoneName")?.value;
    return part ?? "";
  } catch {
    return "";
  }
}
export const tzCity = (tz: string) => (tz === "UTC" ? "UTC" : (tz.split("/").pop() ?? tz).replace(/_/g, " "));
