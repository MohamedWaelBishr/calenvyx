// Day view: single-column time grid + the EventInspector panel on the right (design 05).
import { format, isSameDay, addDays } from "date-fns";
import { useMemo } from "react";
import { cx } from "../../components/ui";
import { eventOnDay, fromDateKey } from "../../lib/dates";
import { useApp } from "../../store/app";
import { EventInspector } from "../inspector";
import { TimeGrid, useVisibleEvents } from "./TimeGrid";

const plural = (n: number, w: string) => `${n} ${w}${n === 1 ? "" : "s"}`;

export function DayView() {
  const cursor = useApp((s) => s.cursor);
  const now = useApp((s) => s.now);
  const selectedEventId = useApp((s) => s.selectedEventId);
  const selectEvent = useApp((s) => s.selectEvent);
  const visible = useVisibleEvents();

  const day = useMemo(() => fromDateKey(cursor), [cursor]);
  const days = useMemo(() => [day], [day]);

  const today = new Date(now);
  const isToday = isSameDay(day, today);
  const rel = isToday ? "TODAY" : isSameDay(day, addDays(today, 1)) ? "TOMORROW" : isSameDay(day, addDays(today, -1)) ? "YESTERDAY" : null;

  const summary = useMemo(() => {
    const evs = visible.filter((e) => eventOnDay(e, day));
    if (!evs.length) return "No events";
    const cals = new Set(evs.map((e) => e.calendarId)).size;
    const accts = new Set(evs.map((e) => e.accountId)).size;
    return [plural(evs.length, "event"), plural(cals, "calendar"), plural(accts, "account")].join(" · ");
  }, [visible, day]);

  const header = (
    <div className={cx("tg-dayhead", isToday && "tg-dayhead--today")}>
      <div className="tg-dayhead__num">{format(day, "d")}</div>
      <div className="tg-dayhead__text">
        <div className="tg-dayhead__wd">{format(day, "EEEE").toUpperCase()}{rel && ` · ${rel}`}</div>
        <div className="tg-dayhead__sum">{summary}</div>
      </div>
    </div>
  );

  return (
    <div className="tg-dayview">
      <TimeGrid
        variant="day"
        days={days}
        header={header}
        activeEventId={selectedEventId}
        solidActive
        onEventActivate={(ev) => selectEvent(ev.id)}
      />
      <aside className="tg-dayview__inspector">
        <EventInspector eventId={selectedEventId} />
      </aside>
    </div>
  );
}
