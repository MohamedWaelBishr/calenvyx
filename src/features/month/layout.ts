// Month grid layout: splits events into multi-day bars (lane-packed per week row) and per-day timed lines.
import { addDays, differenceInCalendarDays, startOfDay } from "date-fns";
import { eventBounds, eventOnDay, spanDays } from "../../lib/dates";
import type { CalendarEvent } from "../../lib/types";

export interface BarSeg {
  ev: CalendarEvent;
  c0: number;
  c1: number;
  lane: number;
  contL: boolean;
  contR: boolean;
}

export interface WeekLayout {
  days: Date[];
  bars: BarSeg[];
  /** lanes occupied per column */
  lanes: number[][];
  timed: CalendarEvent[][];
  laneCount: number;
}

export const isBarEvent = (e: CalendarEvent) => e.allDay || spanDays(e) > 1;

function lastDayOf(e: CalendarEvent): Date {
  const { start, end } = eventBounds(e);
  const last = e.allDay ? addDays(end, -1) : new Date(end.getTime() - 1);
  return startOfDay(last < start ? start : last);
}

export function layoutWeek(days: Date[], events: CalendarEvent[]): WeekLayout {
  const rowStart = startOfDay(days[0]);
  const rowEnd = addDays(rowStart, days.length);
  const barEvents = events
    .filter((e) => isBarEvent(e))
    .filter((e) => {
      const { start } = eventBounds(e);
      return start < rowEnd && lastDayOf(e) >= rowStart;
    })
    .sort((a, b) => {
      const sa = eventBounds(a).start.getTime(), sb = eventBounds(b).start.getTime();
      if (sa !== sb) return sa - sb;
      const la = lastDayOf(a).getTime(), lb = lastDayOf(b).getTime();
      if (la !== lb) return lb - la;
      return Number(b.allDay) - Number(a.allDay) || a.title.localeCompare(b.title);
    });

  const lanes: number[][] = days.map(() => []);
  const bars: BarSeg[] = [];
  for (const ev of barEvents) {
    const { start } = eventBounds(ev);
    const last = lastDayOf(ev);
    const c0 = Math.max(0, differenceInCalendarDays(start, rowStart));
    const c1 = Math.min(days.length - 1, differenceInCalendarDays(last, rowStart));
    if (c1 < c0) continue;
    let lane = 0;
    const taken = (l: number) => { for (let c = c0; c <= c1; c++) if (lanes[c].includes(l)) return true; return false; };
    while (taken(lane)) lane++;
    for (let c = c0; c <= c1; c++) lanes[c].push(lane);
    bars.push({ ev, c0, c1, lane, contL: startOfDay(start) < rowStart, contR: last >= rowEnd });
  }

  const timed = days.map((d) =>
    events
      .filter((e) => !isBarEvent(e) && eventOnDay(e, d))
      .sort((a, b) => a.start.localeCompare(b.start) || a.title.localeCompare(b.title)),
  );
  const laneCount = bars.reduce((m, b) => Math.max(m, b.lane + 1), 0);
  return { days, bars, lanes, timed, laneCount };
}

export interface CellPlan {
  /** [slot, event] pairs for timed lines that are shown */
  shown: { slot: number; ev: CalendarEvent }[];
  moreSlot: number | null;
  moreCount: number;
}

/**
 * Decide what fits in a cell with `lines` line slots. Bars use lanes < laneLimit; timed events fill the
 * free slots; when something doesn't fit, the last free slot becomes "+N more".
 */
export function planCell(lanesInCell: number[], laneLimit: number, timed: CalendarEvent[], lines: number): CellPlan {
  const visibleLanes = new Set(lanesInCell.filter((l) => l < laneLimit));
  const hiddenBars = lanesInCell.length - visibleLanes.size;
  const free: number[] = [];
  for (let s = 0; s < lines; s++) if (!visibleLanes.has(s)) free.push(s);
  if (hiddenBars === 0 && timed.length <= free.length) {
    return { shown: timed.map((ev, i) => ({ slot: free[i], ev })), moreSlot: null, moreCount: 0 };
  }
  if (!free.length) return { shown: [], moreSlot: null, moreCount: hiddenBars + timed.length };
  const moreSlot = free[free.length - 1];
  const slots = free.slice(0, -1);
  const shown = timed.slice(0, slots.length).map((ev, i) => ({ slot: slots[i], ev }));
  return { shown, moreSlot, moreCount: hiddenBars + timed.length - shown.length };
}
