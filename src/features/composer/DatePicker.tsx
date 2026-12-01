// Mini-month date picker popover used by the composer's date pills.
import { CaretLeft, CaretRight } from "@phosphor-icons/react";
import { addDays, addMonths, format, isSameDay, isSameMonth, startOfMonth, startOfWeek } from "date-fns";
import { useEffect, useRef, useState } from "react";
import { Floating, cx, type Anchor } from "../../components/ui";
import { useApp } from "../../store/app";

export function DatePicker({ anchor, value, onPick, onClose, min }: {
  anchor: Anchor; value: Date; onPick: (d: Date) => void; onClose: () => void; min?: Date;
}) {
  const weekStartsOn = useApp((s) => s.settings.weekStartsOn);
  const now = useApp((s) => s.now);
  const [month, setMonth] = useState(() => startOfMonth(value));
  const [focus, setFocus] = useState(value);
  const gridRef = useRef<HTMLDivElement>(null);

  const first = startOfWeek(month, { weekStartsOn });
  const days = Array.from({ length: 42 }, (_, i) => addDays(first, i));
  const letters = Array.from({ length: 7 }, (_, i) => format(addDays(first, i), "EEEEE"));
  const today = new Date(now);

  useEffect(() => { gridRef.current?.focus(); }, []);
  useEffect(() => { if (!isSameMonth(focus, month)) setMonth(startOfMonth(focus)); }, [focus, month]);

  // Arrow buttons move the keyboard focus along with the view; otherwise the sync effect above would
  // snap the view straight back to the month that holds `focus`. addMonths clamps the day (Jan 31 → Feb 28).
  const go = (n: number) => { setMonth((m) => addMonths(m, n)); setFocus((f) => addMonths(f, n)); };

  const disabled = (d: Date) => !!min && d < new Date(min.getFullYear(), min.getMonth(), min.getDate());
  const onKey = (e: React.KeyboardEvent) => {
    const step: Record<string, number> = { ArrowLeft: -1, ArrowRight: 1, ArrowUp: -7, ArrowDown: 7 };
    if (e.key in step) { e.preventDefault(); setFocus((f) => addDays(f, step[e.key])); }
    else if (e.key === "Enter" || e.key === " ") { e.preventDefault(); if (!disabled(focus)) { onPick(focus); onClose(); } }
  };

  return (
    <Floating anchor={anchor} className="ui-popover cmp-pop cmp-dp" onClose={onClose}>
      <div className="cmp-dp__head">
        <span className="cmp-dp__title">{format(month, "MMMM yyyy")}</span>
        <div className="cmp-dp__nav">
          <button className="ui-icon-btn cmp-dp__navbtn" aria-label="Previous month" onClick={() => go(-1)}><CaretLeft size={13} /></button>
          <button className="ui-icon-btn cmp-dp__navbtn" aria-label="Next month" onClick={() => go(1)}><CaretRight size={13} /></button>
        </div>
      </div>
      <div className="cmp-dp__grid" ref={gridRef} tabIndex={0} onKeyDown={onKey} role="grid" aria-label={format(month, "MMMM yyyy")}>
        {letters.map((l, i) => <span key={`l${i}`} className="cmp-dp__dow">{l}</span>)}
        {days.map((d) => {
          const sel = isSameDay(d, value);
          return (
            <button
              key={d.toISOString()}
              disabled={disabled(d)}
              className={cx("cmp-dp__day", !isSameMonth(d, month) && "cmp-dp__day--other", isSameDay(d, today) && "cmp-dp__day--today",
                sel && "cmp-dp__day--sel", isSameDay(d, focus) && "cmp-dp__day--focus")}
              onClick={() => { onPick(d); onClose(); }}
            >
              {d.getDate()}
            </button>
          );
        })}
      </div>
    </Floating>
  );
}
