// Pure layout helpers for the time grid (no React, no DOM) — unit-test friendly.
import { addDays, differenceInCalendarDays, startOfDay } from "date-fns";
import { eventBounds } from "../../lib/dates";
import type { CalendarEvent } from "../../lib/types";

export const SNAP_MIN = 15;
export const DAY_MIN = 24 * 60;

/** Snap minutes to a step: "floor" | "round" | "ceil". */
export function snap(min: number, step = SNAP_MIN, mode: "floor" | "round" | "ceil" = "round"): number {
  const f = mode === "floor" ? Math.floor : mode === "ceil" ? Math.ceil : Math.round;
  return f(min / step) * step;
}

export const clamp = (v: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, v));

/** Wall-clock minutes since local midnight (fractional: includes seconds). Matches the hour labels / now line. */
export const wallMinutes = (d: Date) => d.getHours() * 60 + d.getMinutes() + d.getSeconds() / 60 + d.getMilliseconds() / 60_000;

/**
 * The instant at wall-clock minute `m` of `day`'s local calendar date. Unlike `addMinutes(startOfDay(day), m)`
 * this stays on the wall clock across DST changes (10:00 on a 23h day is 10:00, not 11:00). `m` may be
 * negative or ≥ 1440 (rolls into the neighbouring days; 1440 = next midnight).
 */
export { atMinutes } from "../../lib/dates";

// ---------------------------------------------------------------------------------------------
// Timed events: overlap columns
// ---------------------------------------------------------------------------------------------

export interface Interval {
  id: string;
  /** Minutes since the start of the day column (may be < 0 / > 1440 only if not clamped by caller). */
  start: number;
  end: number;
}

export interface Placed {
  id: string;
  /** 0-based column inside its cluster. */
  col: number;
  /** Total columns of its cluster. */
  cols: number;
  /** How many columns it may span to the right (≥1) without hitting another event. */
  span: number;
}

/**
 * Google-Calendar-like overlap layout.
 * 1. sort by start (longer first on ties)
 * 2. group transitively-overlapping events into clusters
 * 3. inside a cluster, greedily put each event into the first column whose last event ended
 * 4. each event then expands right across columns that are free for its whole duration
 * `minVisual` = the minimum visual duration (short events still occupy a readable block).
 */
export function layoutDay(items: Interval[], minVisual = 20): Map<string, Placed> {
  const out = new Map<string, Placed>();
  const sorted = [...items]
    .map((it) => ({ ...it, vEnd: Math.max(it.end, it.start + minVisual) }))
    .sort((a, b) => a.start - b.start || b.vEnd - a.vEnd || a.id.localeCompare(b.id));

  let cluster: typeof sorted = [];
  let clusterEnd = -Infinity;
  const flush = () => {
    if (!cluster.length) return;
    const colEnds: number[] = [];
    const colOf = new Map<string, number>();
    const byCol: (typeof sorted)[] = [];
    for (const it of cluster) {
      let c = colEnds.findIndex((end) => end <= it.start);
      if (c === -1) { c = colEnds.length; colEnds.push(it.vEnd); byCol.push([]); }
      else colEnds[c] = it.vEnd;
      colOf.set(it.id, c);
      byCol[c].push(it);
    }
    const cols = colEnds.length;
    for (const it of cluster) {
      const col = colOf.get(it.id)!;
      let span = 1;
      for (let k = col + 1; k < cols; k++) {
        const blocked = byCol[k].some((o) => o.start < it.vEnd && o.vEnd > it.start);
        if (blocked) break;
        span++;
      }
      out.set(it.id, { id: it.id, col, cols, span });
    }
    cluster = [];
  };
  for (const it of sorted) {
    if (it.start >= clusterEnd) { flush(); clusterEnd = -Infinity; }
    cluster.push(it);
    clusterEnd = Math.max(clusterEnd, it.vEnd);
  }
  flush();
  return out;
}

// ---------------------------------------------------------------------------------------------
// Splitting events across day columns
// ---------------------------------------------------------------------------------------------

/** Should this event live in the all-day row (all-day, or a timed event lasting ≥ one calendar day)? */
export function isAllDayRow(e: Pick<CalendarEvent, "allDay" | "start" | "end">): boolean {
  if (e.allDay) return true;
  const { start, end } = eventBounds(e);
  // Wall-clock day, not 24 elapsed hours: midnight→midnight on a 23h/25h DST day is still a full day.
  return end >= addDays(start, 1);
}

export interface Segment {
  event: CalendarEvent;
  /** Day column index. */
  day: number;
  /** Minutes since that day's midnight. */
  start: number;
  end: number;
  /** Segment contains the real start / end of the event (multi-day timed events are split). */
  isStart: boolean;
  isEnd: boolean;
}

/** Splits timed events into per-day segments for `days` (local midnights). */
export function timedSegments(events: CalendarEvent[], days: Date[]): Segment[] {
  const segs: Segment[] = [];
  for (const event of events) {
    if (isAllDayRow(event)) continue;
    const { start, end } = eventBounds(event);
    const realEnd = end > start ? end : new Date(start.getTime() + 60_000);
    days.forEach((d, day) => {
      const ds = startOfDay(d);
      const de = addDays(ds, 1);
      if (!(start < de && realEnd > ds)) return;
      // Wall-clock minutes (as the hour labels are), not elapsed minutes since midnight — they differ on DST days.
      const s = start > ds ? wallMinutes(start) : 0;
      let e = realEnd < de ? wallMinutes(realEnd) : DAY_MIN;
      if (e <= s) e = Math.min(s + 1, DAY_MIN); // e.g. inside the repeated fall-back hour
      segs.push({ event, day, start: s, end: e, isStart: start >= ds, isEnd: realEnd <= de });
    });
  }
  return segs;
}

// ---------------------------------------------------------------------------------------------
// All-day row
// ---------------------------------------------------------------------------------------------

export interface AllDayBar {
  event: CalendarEvent;
  startCol: number;
  /** exclusive */
  endCol: number;
  row: number;
  /** Event continues before the first / after the last visible column. */
  clippedStart: boolean;
  clippedEnd: boolean;
}

/** Lays out all-day-row events as bars across `days` columns, stacked greedily into rows. */
export function layoutAllDay(events: CalendarEvent[], days: Date[]): { bars: AllDayBar[]; rowCount: number } {
  if (!days.length) return { bars: [], rowCount: 0 };
  const first = startOfDay(days[0]);
  const n = days.length;
  const raw: Omit<AllDayBar, "row">[] = [];
  for (const event of events) {
    if (!isAllDayRow(event)) continue;
    const { start, end } = eventBounds(event);
    let s = differenceInCalendarDays(start, first);
    // exclusive end: all-day → the end date itself; timed → the day after the end instant's day
    let e = event.allDay ? differenceInCalendarDays(end, first) : differenceInCalendarDays(new Date(end.getTime() - 1), first) + 1;
    if (e <= s) e = s + 1;
    if (e <= 0 || s >= n) continue;
    const clippedStart = s < 0;
    const clippedEnd = e > n;
    s = Math.max(0, s);
    e = Math.min(n, e);
    raw.push({ event, startCol: s, endCol: e, clippedStart, clippedEnd });
  }
  raw.sort((a, b) => a.startCol - b.startCol || (b.endCol - b.startCol) - (a.endCol - a.startCol) || a.event.title.localeCompare(b.event.title));
  const rowEnds: number[] = [];
  const bars: AllDayBar[] = raw.map((b) => {
    let r = rowEnds.findIndex((end) => end <= b.startCol);
    if (r === -1) { r = rowEnds.length; rowEnds.push(b.endCol); }
    else rowEnds[r] = b.endCol;
    return { ...b, row: r };
  });
  return { bars, rowCount: rowEnds.length };
}

/** For a collapsed all-day row showing `visibleRows` rows: hidden-bar count per column. */
export function hiddenPerColumn(bars: AllDayBar[], n: number, visibleRows: number): number[] {
  const counts = new Array(n).fill(0);
  for (const b of bars) {
    if (b.row < visibleRows) continue;
    for (let c = b.startCol; c < b.endCol; c++) counts[c]++;
  }
  return counts;
}

// ---------------------------------------------------------------------------------------------
// Misc
// ---------------------------------------------------------------------------------------------

/** "GMT-8", "GMT+5:30", "GMT" for the local zone at `at`. */
export function gmtLabel(at: Date): string {
  const off = -at.getTimezoneOffset();
  if (off === 0) return "GMT";
  const sign = off > 0 ? "+" : "-";
  const a = Math.abs(off);
  const h = Math.floor(a / 60);
  const m = a % 60;
  return `GMT${sign}${h}${m ? `:${String(m).padStart(2, "0")}` : ""}`;
}

/** Initial scroll offset (px): ~7 AM, or 2h before now when now would sit in the bottom of the view. */
export function initialScrollTop(nowMin: number | null, viewportPx: number, hourPx: number): number {
  const base = 7 * hourPx;
  if (nowMin == null) return base;
  const nowPx = (nowMin / 60) * hourPx;
  if (nowPx > base + viewportPx - 2 * hourPx) return Math.max(0, nowPx - 2 * hourPx);
  return base;
}
