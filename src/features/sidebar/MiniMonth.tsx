// Sidebar mini month: navigable month grid (6 rows) highlighting today and the visible range.
import { CaretLeft, CaretRight } from "@phosphor-icons/react";
import { addDays, addMonths, format, isSameDay, isSameMonth, startOfMonth, startOfWeek } from "date-fns";
import { useEffect, useMemo, useState } from "react";
import { cx } from "../../components/ui";
import { fromDateKey, viewRange } from "../../lib/dates";
import { useApp } from "../../store/app";

const LETTERS = ["S", "M", "T", "W", "T", "F", "S"];

export function MiniMonth() {
  const cursor = useApp((s) => s.cursor);
  const view = useApp((s) => s.view);
  const now = useApp((s) => s.now);
  const weekStartsOn = useApp((s) => s.settings.weekStartsOn);
  const goToDate = useApp((s) => s.goToDate);

  const cursorDate = useMemo(() => fromDateKey(cursor), [cursor]);
  const [month, setMonth] = useState(() => startOfMonth(cursorDate));
  useEffect(() => setMonth(startOfMonth(cursorDate)), [cursorDate]);

  const today = new Date(now);
  const gridStart = startOfWeek(month, { weekStartsOn });
  const rows = Array.from({ length: 6 }, (_, r) => Array.from({ length: 7 }, (_, c) => addDays(gridStart, r * 7 + c)));
  const weekStart = view === "week" ? viewRange("week", cursorDate, weekStartsOn).start : null;
  const letters = [...LETTERS.slice(weekStartsOn), ...LETTERS.slice(0, weekStartsOn)];

  return (
    <div className="mm">
      <div className="mm__head">
        <button className="mm__title" onClick={() => goToDate(month, "month")} title="Open month">{format(month, "MMMM yyyy")}</button>
        <div className="mm__arrows">
          <button aria-label="Previous month" onClick={() => setMonth((m) => addMonths(m, -1))}><CaretLeft size={13} /></button>
          <button aria-label="Next month" onClick={() => setMonth((m) => addMonths(m, 1))}><CaretRight size={13} /></button>
        </div>
      </div>
      <div className="mm__grid" role="grid">
        <div className="mm__row mm__row--letters">
          {letters.map((l, i) => <div key={i} className="mm__letter">{l}</div>)}
        </div>
        {rows.map((row, r) => {
          const inRange = !!weekStart && isSameDay(row[0], weekStart);
          return (
            <div key={r} className={cx("mm__row", inRange && "mm__row--range")} role="row">
              {row.map((d) => {
                const isToday = isSameDay(d, today);
                const isCursor = view === "day" && isSameDay(d, cursorDate);
                return (
                  <button
                    key={d.getTime()}
                    role="gridcell"
                    className={cx("mm__day", !isSameMonth(d, month) && "mm__day--other", isToday && "mm__day--today", isCursor && !isToday && "mm__day--cursor")}
                    onClick={() => goToDate(d)}
                    title={format(d, "EEEE, MMMM d, yyyy")}
                  >
                    <span>{format(d, "d")}</span>
                  </button>
                );
              })}
            </div>
          );
        })}
      </div>
    </div>
  );
}
