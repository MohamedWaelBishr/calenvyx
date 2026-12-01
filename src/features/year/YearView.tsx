// OWNER: events agent. Year view: 12 mini months (4 × 3), event dots, today circle.
import { addDays, addMonths, differenceInCalendarDays, format, isSameDay, isSameMonth, isWeekend, startOfDay, startOfMonth, startOfWeek, startOfYear } from "date-fns";
import { useMemo } from "react";
import { cx } from "../../components/ui";
import { eventBounds, fromDateKey, toDateKey } from "../../lib/dates";
import { eventColor, selectVisibleEvents, useApp } from "../../store/app";
import "./year.css";

export function YearView() {
  const cursorKey = useApp((s) => s.cursor);
  const weekStartsOn = useApp((s) => s.settings.weekStartsOn);
  const events = useApp((s) => s.events);
  const calendars = useApp((s) => s.calendars);
  const searchQuery = useApp((s) => s.searchQuery);
  const now = useApp((s) => s.now);
  const goToDate = useApp((s) => s.goToDate);

  const year = startOfYear(fromDateKey(cursorKey));
  const yearKey = year.getTime();
  const today = new Date(now);

  /** dateKey → { color of the first event that day, count } */
  const dots = useMemo(() => {
    const calMap = new Map(calendars.map((c) => [c.id, c] as const));
    const visible = selectVisibleEvents({ events, calendars, searchQuery })
      .filter((e) => e.selfResponse !== "declined")
      .sort((a, b) => a.start.localeCompare(b.start) || Number(b.allDay) - Number(a.allDay));
    const map = new Map<string, { color: string; count: number }>();
    for (const e of visible) {
      const { start, end } = eventBounds(e);
      const last = startOfDay(e.allDay ? addDays(end, -1) : new Date(end.getTime() - 1));
      const n = Math.min(62, Math.max(0, differenceInCalendarDays(last, start)));
      for (let i = 0; i <= n; i++) {
        const k = toDateKey(addDays(startOfDay(start), i));
        const cur = map.get(k);
        if (cur) cur.count++;
        else map.set(k, { color: eventColor(e, calMap.get(e.calendarId)), count: 1 });
      }
    }
    return map;
  }, [events, calendars, searchQuery]);

  const months = Array.from({ length: 12 }, (_, i) => addMonths(new Date(yearKey), i));
  const letters = Array.from({ length: 7 }, (_, i) => format(addDays(startOfWeek(new Date(yearKey), { weekStartsOn }), i), "EEEEE"));

  return (
    <div className="yv">
      <div className="yv-grid">
        {months.map((m) => {
          const first = startOfWeek(startOfMonth(m), { weekStartsOn });
          const days = Array.from({ length: 42 }, (_, i) => addDays(first, i));
          const isCurrent = isSameMonth(m, today);
          return (
            <section key={m.getMonth()} className="yv-month" aria-label={format(m, "MMMM yyyy")}>
              <button className={cx("yv-month__title", isCurrent && "yv-month__title--current")} onClick={() => goToDate(m, "month")}>
                {format(m, "MMMM")}
              </button>
              <div className="yv-days" role="grid">
                {letters.map((l, i) => <span key={`l${i}`} className="yv-dow">{l}</span>)}
                {days.map((d) => {
                  if (!isSameMonth(d, m)) return <span key={d.getTime()} className="yv-day yv-day--blank" />;
                  const k = toDateKey(d);
                  const dot = dots.get(k);
                  const isToday = isSameDay(d, today);
                  return (
                    <button
                      key={d.getTime()}
                      className={cx("yv-day", isToday && "yv-day--today", isWeekend(d) && "yv-day--weekend")}
                      onClick={() => goToDate(d, "day")}
                      title={`${format(d, "EEEE, MMMM d")}${dot ? ` · ${dot.count} event${dot.count === 1 ? "" : "s"}` : ""}`}
                    >
                      <span className="yv-day__num">{d.getDate()}</span>
                      <span className="yv-day__dot" style={dot ? { background: dot.color } : undefined} />
                    </button>
                  );
                })}
              </div>
            </section>
          );
        })}
      </div>
    </div>
  );
}
