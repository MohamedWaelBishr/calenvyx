// Date helpers shared by all views. Local time zone = the Mac's time zone.
import {
  addDays, addMonths, addWeeks, addYears, differenceInCalendarDays, endOfMonth, format,
  parseISO, startOfDay, startOfMonth, startOfWeek, startOfYear,
} from "date-fns";
import type { CalendarEvent, ViewMode } from "./types";

export const HOUR_PX = 56; // vertical scale of time grids (matches design)

/** "YYYY-MM-DD" for a local date. */
export const toDateKey = (d: Date): string => format(d, "yyyy-MM-dd");
/** Parse "YYYY-MM-DD" as LOCAL midnight (parseISO does that for date-only strings). */
export const fromDateKey = (k: string): Date => parseISO(k);

/** RFC3339 with local offset, e.g. 2026-12-01T14:00:00-08:00 */
export const toRfc3339 = (d: Date): string => format(d, "yyyy-MM-dd'T'HH:mm:ssxxx");

/** Visible [start, end) for a view around `cursor`. Month = 6 full weeks. */
export function viewRange(view: ViewMode, cursor: Date, weekStartsOn: 0 | 1): { start: Date; end: Date } {
  switch (view) {
    case "day": {
      const s = startOfDay(cursor);
      return { start: s, end: addDays(s, 1) };
    }
    case "week": {
      const s = startOfWeek(cursor, { weekStartsOn });
      return { start: s, end: addDays(s, 7) };
    }
    case "month": {
      const s = startOfWeek(startOfMonth(cursor), { weekStartsOn });
      return { start: s, end: addDays(s, 42) };
    }
    case "year": {
      const s = startOfYear(cursor);
      return { start: startOfWeek(s, { weekStartsOn }), end: addDays(startOfWeek(endOfMonth(addMonths(s, 11)), { weekStartsOn }), 7) };
    }
  }
}

export function stepCursor(view: ViewMode, cursor: Date, dir: 1 | -1): Date {
  switch (view) {
    case "day": return addDays(cursor, dir);
    case "week": return addWeeks(cursor, dir);
    case "month": return addMonths(cursor, dir);
    case "year": return addYears(cursor, dir);
  }
}

/** Event start/end as local Dates. All-day: local midnight of start, end exclusive. */
export function eventBounds(e: Pick<CalendarEvent, "start" | "end" | "allDay">): { start: Date; end: Date } {
  return { start: parseISO(e.start), end: parseISO(e.end) };
}

/** Does the event overlap the local day `day`? */
export function eventOnDay(e: CalendarEvent, day: Date): boolean {
  const { start, end } = eventBounds(e);
  const ds = startOfDay(day);
  const de = addDays(ds, 1);
  return start < de && end > ds;
}

/** Number of days an event spans (all-day exclusive end; timed events crossing midnight count both). */
export function spanDays(e: CalendarEvent): number {
  const { start, end } = eventBounds(e);
  if (e.allDay) return Math.max(1, differenceInCalendarDays(end, start));
  return Math.max(1, differenceInCalendarDays(new Date(end.getTime() - 1), start) + 1);
}

/** "9", "9:30", "12:30" + optional meridiem. */
export function fmtTime(d: Date, withMeridiem = true): string {
  const m = d.getMinutes();
  const base = m === 0 ? format(d, "h") : format(d, "h:mm");
  return withMeridiem ? `${base} ${format(d, "a")}` : base;
}

/** "10 – 11:30 AM", "11 AM – 12 PM" (design format). */
export function fmtRange(start: Date, end: Date): string {
  const sameMeridiem = format(start, "a") === format(end, "a");
  return sameMeridiem ? `${fmtTime(start, false)} – ${fmtTime(end)}` : `${fmtTime(start)} – ${fmtTime(end)}`;
}

/** Compact month-cell time: "9a", "12:30p". */
export function fmtCompact(d: Date): string {
  const m = d.getMinutes();
  return `${format(d, m === 0 ? "h" : "h:mm")}${format(d, "a").toLowerCase()[0]}`;
}

/**
 * The instant at wall-clock minute `m` of `day`'s local date. Unlike `addMinutes(startOfDay(day), m)` this stays
 * on the wall clock across DST changes. `m` may be < 0 or ≥ 1440 (rolls into neighbouring days).
 */
export function atMinutes(day: Date, m: number): Date {
  const d = new Date(day.getTime());
  d.setHours(0, 0, 0, Math.round(m * 60_000));
  return d;
}

/** Minutes since local midnight. */
export const minutesOfDay = (d: Date) => d.getHours() * 60 + d.getMinutes();
