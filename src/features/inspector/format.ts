// Text helpers for event details (inspector, popover, composer). OWNER: events agent.
import { addDays, differenceInCalendarDays, format, isSameDay, parseISO } from "date-fns";
import { CALENDAR_SWATCHES } from "../../lib/colors";
import { eventBounds } from "../../lib/dates";
import type { Attendee, CalendarEvent } from "../../lib/types";

/** "2:00 PM" style — the details panel always shows minutes. */
export const fmtHM = (d: Date) => format(d, "h:mm a");

/** "2:00 – 3:00 PM", "11:30 AM – 12:30 PM". */
export function fmtRangeHM(start: Date, end: Date): string {
  const same = format(start, "a") === format(end, "a");
  return same ? `${format(start, "h:mm")} – ${fmtHM(end)}` : `${fmtHM(start)} – ${fmtHM(end)}`;
}

/** Human line for when an event happens (design: "Tuesday, Dec 1 · 2:00 – 3:00 PM"). */
export function fmtWhen(e: Pick<CalendarEvent, "start" | "end" | "allDay">): string {
  const { start, end } = eventBounds(e);
  if (e.allDay) {
    const last = addDays(end, -1);
    if (differenceInCalendarDays(last, start) <= 0) return `${format(start, "EEEE, MMM d")} · All day`;
    const sameYear = start.getFullYear() === last.getFullYear();
    return `${format(start, sameYear ? "EEE, MMM d" : "EEE, MMM d, yyyy")} – ${format(last, sameYear ? "EEE, MMM d" : "EEE, MMM d, yyyy")} · All day`;
  }
  if (isSameDay(start, end) || end.getTime() - start.getTime() === 0) return `${format(start, "EEEE, MMM d")} · ${fmtRangeHM(start, end)}`;
  // ends exactly at midnight of the next day → still a single-day event
  if (differenceInCalendarDays(end, start) === 1 && end.getHours() === 0 && end.getMinutes() === 0)
    return `${format(start, "EEEE, MMM d")} · ${fmtHM(start)} – 12:00 AM`;
  return `${format(start, "EEE, MMM d")}, ${fmtHM(start)} – ${format(end, "EEE, MMM d")}, ${fmtHM(end)}`;
}

/** Compact range used in conflict banner / lists: "2:30 – 3:30 PM" or "All day". */
export function fmtShortRange(e: Pick<CalendarEvent, "start" | "end" | "allDay">): string {
  if (e.allDay) return "All day";
  const { start, end } = eventBounds(e);
  return isSameDay(start, end) ? fmtRangeHM(start, end) : `${format(start, "MMM d")} ${fmtHM(start)} – ${format(end, "MMM d")} ${fmtHM(end)}`;
}

export function fmtDuration(mins: number): string {
  if (mins < 60) return `${mins} min`;
  const h = +(mins / 60).toFixed(2);
  return `${h} hr${h === 1 ? "" : "s"}`;
}

export function fmtReminder(mins: number): string {
  if (mins === 0) return "At time of event";
  if (mins % 10080 === 0) { const w = mins / 10080; return `${w} week${w > 1 ? "s" : ""} before`; }
  if (mins % 1440 === 0) { const d = mins / 1440; return `${d} day${d > 1 ? "s" : ""} before`; }
  if (mins % 60 === 0) { const h = mins / 60; return `${h} hour${h > 1 ? "s" : ""} before`; }
  return `${mins} minute${mins > 1 ? "s" : ""} before`;
}

// ---------------- RRULE → text ----------------
const DAY_NAMES: Record<string, string> = { MO: "Monday", TU: "Tuesday", WE: "Wednesday", TH: "Thursday", FR: "Friday", SA: "Saturday", SU: "Sunday" };
const DAY_ORDER = ["SU", "MO", "TU", "WE", "TH", "FR", "SA"];
const ORD: Record<string, string> = { "1": "first", "2": "second", "3": "third", "4": "fourth", "5": "fifth", "-1": "last" };
const UNIT: Record<string, [string, string]> = { DAILY: ["day", "Daily"], WEEKLY: ["week", "Weekly"], MONTHLY: ["month", "Monthly"], YEARLY: ["year", "Annually"] };

export const WEEKDAY_CODES = DAY_ORDER;

function parseUntil(v: string): Date | null {
  const m = /^(\d{4})(\d{2})(\d{2})(?:T(\d{2})(\d{2})(\d{2})(Z)?)?$/.exec(v);
  if (!m) return null;
  const [, y, mo, d, h, mi, s, z] = m;
  if (h && z) return new Date(Date.UTC(+y, +mo - 1, +d, +h, +mi, +s));
  return new Date(+y, +mo - 1, +d, h ? +h : 0, mi ? +mi : 0, s ? +s : 0);
}

/**
 * "RRULE:FREQ=WEEKLY;INTERVAL=2;BYDAY=TU" → "Every 2 weeks on Tuesday".
 * Returns null when no RRULE line is present. `start` gives context for implicit days.
 */
export function rruleToText(recurrence: string[], start?: Date): string | null {
  const line = recurrence.find((r) => r.toUpperCase().startsWith("RRULE:"));
  if (!line) return null;
  const parts: Record<string, string> = {};
  for (const kv of line.slice(6).split(";")) {
    const [k, v] = kv.split("=");
    if (k && v) parts[k.toUpperCase()] = v.toUpperCase();
  }
  const freq = parts.FREQ;
  const unit = UNIT[freq];
  if (!unit) return "Repeating event";
  const interval = Math.max(1, parseInt(parts.INTERVAL ?? "1", 10) || 1);
  const byday = (parts.BYDAY ?? "").split(",").filter(Boolean);
  let text = interval === 1 ? unit[1] : `Every ${interval} ${unit[0]}s`;

  if (freq === "WEEKLY") {
    const codes = byday.map((d) => d.replace(/^[+-]?\d+/, ""));
    const sorted = [...new Set(codes)].sort((a, b) => DAY_ORDER.indexOf(a) - DAY_ORDER.indexOf(b));
    const isWeekdays = sorted.join(",") === "MO,TU,WE,TH,FR";
    if (isWeekdays && interval === 1) text = "Every weekday";
    else if (sorted.length === 7 && interval === 1) text = "Daily";
    else {
      const names = sorted.length ? sorted.map((c) => DAY_NAMES[c] ?? c) : start ? [format(start, "EEEE")] : [];
      if (names.length) text += ` on ${joinList(names)}`;
    }
  } else if (freq === "MONTHLY") {
    if (parts.BYMONTHDAY) text += ` on day ${parts.BYMONTHDAY.split(",").join(", ")}`;
    else if (byday.length) {
      const m = /^([+-]?\d+)?([A-Z]{2})$/.exec(byday[0]);
      const pos = m?.[1] ?? parts.BYSETPOS;
      if (m && pos && ORD[pos.replace("+", "")]) text += ` on the ${ORD[pos.replace("+", "")]} ${DAY_NAMES[m[2]] ?? m[2]}`;
      else if (m) text += ` on ${DAY_NAMES[m[2]] ?? m[2]}`;
    } else if (start) text += ` on day ${start.getDate()}`;
  } else if (freq === "YEARLY") {
    if (parts.BYMONTH && parts.BYMONTHDAY) {
      const d = new Date(2001, parseInt(parts.BYMONTH, 10) - 1, parseInt(parts.BYMONTHDAY, 10));
      text += ` on ${format(d, "MMM d")}`;
    } else if (start) text += ` on ${format(start, "MMM d")}`;
  }

  if (parts.COUNT) {
    const n = parseInt(parts.COUNT, 10);
    text += `, ${n} time${n === 1 ? "" : "s"}`;
  } else if (parts.UNTIL) {
    const u = parseUntil(parts.UNTIL);
    if (u) text += `, until ${format(u, "MMM d, yyyy")}`;
  }
  return text;
}

const joinList = (xs: string[]) => (xs.length <= 1 ? xs.join("") : `${xs.slice(0, -1).join(", ")} and ${xs[xs.length - 1]}`);

// ---------------- guests ----------------
export function initials(a: Pick<Attendee, "name" | "email">): string {
  const src = (a.name ?? "").trim();
  if (src) {
    const words = src.split(/\s+/).filter((w) => /[\p{L}\p{N}]/u.test(w[0] ?? ""));
    if (words.length >= 2) return (words[0][0] + words[words.length - 1][0]).toUpperCase();
    if (words.length === 1) return words[0].slice(0, 2).toUpperCase();
  }
  const local = a.email.split("@")[0] ?? "?";
  const segs = local.split(/[._-]+/).filter(Boolean);
  if (segs.length >= 2) return (segs[0][0] + segs[1][0]).toUpperCase();
  return (local[0] ?? "?").toUpperCase();
}

/** Stable color for a person (hash of their email into the palette). */
export function personColor(email: string): string {
  let h = 2166136261;
  for (const ch of email.toLowerCase()) h = Math.imul(h ^ ch.charCodeAt(0), 16777619);
  return CALENDAR_SWATCHES[Math.abs(h) % CALENDAR_SWATCHES.length];
}

export function guestSummary(attendees: Attendee[]): string {
  const c = { accepted: 0, tentative: 0, declined: 0, needsAction: 0 };
  for (const a of attendees) c[a.responseStatus]++;
  const parts: string[] = [];
  if (c.accepted) parts.push(`${c.accepted} yes`);
  if (c.tentative) parts.push(`${c.tentative} maybe`);
  if (c.declined) parts.push(`${c.declined} no`);
  if (c.needsAction) parts.push(`${c.needsAction} awaiting`);
  return parts.join(", ");
}

export const isEmail = (s: string) => /^[^\s@,;<>()]+@[^\s@,;<>()]+\.[^\s@,;<>()]{2,}$/.test(s.trim());

/** Apple Maps search link (location may itself be a URL). */
export function mapsUrl(location: string): string {
  if (/^https?:\/\//i.test(location.trim())) return location.trim();
  return `https://maps.apple.com/?q=${encodeURIComponent(location)}`;
}

/** Parse helper re-exported for callers that only have strings. */
export const parseTime = (s: string) => parseISO(s);
