// OWNER: events agent. Month grid (design 04): 6 weeks, multi-day bars, timed lines, "+N more".
import { CaretLeft, CaretRight } from "@phosphor-icons/react";
import { addDays, format, isSameDay, isSameMonth, isWeekend, startOfMonth, startOfWeek } from "date-fns";
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { cx, rectToAnchor, type Anchor } from "../../components/ui";
import { eventPalette } from "../../lib/colors";
import { atMinutes, eventBounds, fmtCompact, fromDateKey, toDateKey, toRfc3339 } from "../../lib/dates";
import type { CalendarEvent } from "../../lib/types";
import { eventColor, selectVisibleEvents, useApp } from "../../store/app";
import { EventPopover } from "../inspector";
import { layoutWeek, planCell, type WeekLayout } from "./layout";
import "./month.css";

const SLOT0 = 33; // first line offset inside a cell (below the day number)
const SLOT_H = 21; // line pitch
const BOTTOM_PAD = 4;

export function MonthView() {
  const cursorKey = useApp((s) => s.cursor);
  const weekStartsOn = useApp((s) => s.settings.weekStartsOn);
  const events = useApp((s) => s.events);
  const calendars = useApp((s) => s.calendars);
  const searchQuery = useApp((s) => s.searchQuery);
  const now = useApp((s) => s.now);
  const dark = useApp((s) => s.resolvedTheme === "dark");
  useApp((s) => s.paletteKey); // re-render on palette change (event tints follow the palette surface)
  const goToDate = useApp((s) => s.goToDate);
  const openComposer = useApp((s) => s.openComposer);
  const composingDay = useApp((s) => (s.composer?.mode === "create" && s.composer.anchor ? s.composer.draft.start.slice(0, 10) : null));

  const cursor = fromDateKey(cursorKey);
  const monthStart = startOfMonth(cursor);
  const gridStart = startOfWeek(monthStart, { weekStartsOn });
  const gridKey = gridStart.getTime();

  const visible = useMemo(() => selectVisibleEvents({ events, calendars, searchQuery }), [events, calendars, searchQuery]);
  const calMap = useMemo(() => new Map(calendars.map((c) => [c.id, c] as const)), [calendars]);
  const weeks = useMemo<WeekLayout[]>(() => {
    const start = new Date(gridKey);
    return Array.from({ length: 6 }, (_, w) => layoutWeek(Array.from({ length: 7 }, (_, d) => addDays(start, w * 7 + d)), visible));
  }, [gridKey, visible]);

  // measured row height → how many lines fit
  const gridRef = useRef<HTMLDivElement>(null);
  const [rowH, setRowH] = useState(135);
  useLayoutEffect(() => {
    const el = gridRef.current;
    if (!el) return;
    const measure = () => setRowH(el.clientHeight / 6);
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  const lines = Math.max(1, Math.floor((rowH - SLOT0 - BOTTOM_PAD + 2) / SLOT_H));

  const [pop, setPop] = useState<{ id: string; anchor: Anchor } | null>(null);
  useEffect(() => setPop(null), [cursorKey]);

  const today = new Date(now);
  const color = (e: CalendarEvent) => eventPalette(eventColor(e, calMap.get(e.calendarId)), dark);
  const isPast = (e: CalendarEvent) => eventBounds(e).end.getTime() <= now;

  const openPop = (id: string, el: HTMLElement) => setPop({ id, anchor: rectToAnchor(el.getBoundingClientRect()) });

  const weekdayLabels = weeks[0].days.map((d) => format(d, "EEE").toUpperCase());

  return (
    <div className="mv">
      <div className="mv-head" role="row">
        {weekdayLabels.map((l, i) => <div key={i} className="mv-head__cell" role="columnheader">{l}</div>)}
      </div>
      <div className="mv-grid" ref={gridRef} role="grid" aria-label={format(monthStart, "MMMM yyyy")}>
        {weeks.map((wk, wi) => {
          const currentWeek = wk.days.some((d) => isSameDay(d, today));
          let laneLimit = wk.laneCount > lines ? lines - 1 : wk.laneCount;
          if (laneLimit === lines && wk.days.some((_, c) => wk.lanes[c].length >= lines && wk.timed[c].length > 0)) laneLimit = lines - 1;
          laneLimit = Math.max(0, laneLimit);
          return (
            <div key={wi} className={cx("mv-row", currentWeek && "mv-row--current")} role="row">
              {wk.days.map((d, c) => {
                const other = !isSameMonth(d, monthStart);
                const isToday = isSameDay(d, today);
                const plan = planCell(wk.lanes[c], laneLimit, wk.timed[c], lines);
                const label = isToday ? format(d, "MMM d") : d.getDate() === 1 ? format(d, "MMM d") : String(d.getDate());
                return (
                  <div
                    key={c}
                    role="gridcell"
                    className={cx("mv-cell", other && "mv-cell--other", isWeekend(d) && "mv-cell--weekend", composingDay === toDateKey(d) && "mv-cell--composing")}
                    onDoubleClick={(e) => {
                      if ((e.target as HTMLElement).closest(".mv-line, .mv-bar, .mv-more, .mv-num")) return;
                      const s = atMinutes(d, 9 * 60); // wall-clock 9:00 – 10:00 (DST-safe)
                      const en = atMinutes(d, 10 * 60);
                      openComposer({ start: toRfc3339(s), end: toRfc3339(en) }, rectToAnchor(e.currentTarget.getBoundingClientRect()));
                    }}
                  >
                    <button
                      className={cx("mv-num", isToday && "mv-num--today", d.getDate() === 1 && "mv-num--first")}
                      onClick={() => goToDate(d, "day")}
                      title={format(d, "EEEE, MMMM d")}
                    >
                      {label}
                    </button>
                    {plan.shown.map(({ slot, ev }) => {
                      const pal = color(ev);
                      return (
                        <button
                          key={ev.id}
                          className={cx("mv-line", (other || isPast(ev)) && "mv-faded", pop?.id === ev.id && "mv-line--active",
                            ev.selfResponse === "declined" && "mv-line--declined", ev.selfResponse === "needsAction" && "mv-line--pending")}
                          style={{ top: SLOT0 + slot * SLOT_H }}
                          onClick={(e) => openPop(ev.id, e.currentTarget)}
                          title={ev.title}
                        >
                          <span className="mv-line__dot" style={{ background: pal.bar }} />
                          <span className="mv-line__time">{fmtCompact(eventBounds(ev).start)}</span>
                          <span className="mv-line__title">{ev.title || "(No title)"}</span>
                        </button>
                      );
                    })}
                    {plan.moreSlot !== null && plan.moreCount > 0 && (
                      <button className="mv-more" style={{ top: SLOT0 + plan.moreSlot * SLOT_H }} onClick={() => goToDate(d, "day")}>
                        +{plan.moreCount} more
                      </button>
                    )}
                  </div>
                );
              })}
              <div className="mv-bars">
                {wk.bars.filter((b) => b.lane < laneLimit).map((b) => {
                  const pal = color(b.ev);
                  const segStart = wk.days[b.c0], segEnd = wk.days[b.c1];
                  const faded = isPast(b.ev) || (!isSameMonth(segStart, monthStart) && !isSameMonth(segEnd, monthStart));
                  const showTime = !b.ev.allDay && !b.contL;
                  return (
                    <button
                      key={b.ev.id}
                      className={cx("mv-bar", b.contL && "mv-bar--contL", b.contR && "mv-bar--contR", faded && "mv-faded",
                        pop?.id === b.ev.id && "mv-bar--active", b.ev.selfResponse === "declined" && "mv-bar--declined")}
                      style={{
                        left: `calc(${(b.c0 / 7) * 100}% + ${b.contL ? 1 : 5}px)`,
                        width: `calc(${((b.c1 - b.c0 + 1) / 7) * 100}% - ${(b.contL ? 1 : 5) + (b.contR ? 1 : 5)}px)`,
                        top: SLOT0 + b.lane * SLOT_H,
                        background: pal.bar,
                      }}
                      onClick={(e) => openPop(b.ev.id, e.currentTarget)}
                      title={b.ev.title}
                    >
                      {b.contL && <CaretLeft size={11} weight="bold" className="mv-bar__caret" />}
                      <span className="mv-bar__title">
                        {showTime && <span className="mv-bar__time">{fmtCompact(eventBounds(b.ev).start)}</span>}
                        {b.ev.title || "(No title)"}
                      </span>
                      {b.contR && <CaretRight size={11} weight="bold" className="mv-bar__caret mv-bar__caret--r" />}
                    </button>
                  );
                })}
              </div>
            </div>
          );
        })}
      </div>
      {pop && <EventPopover eventId={pop.id} anchor={pop.anchor} onClose={() => setPop(null)} />}
    </div>
  );
}
