// Shared time grid (Week = 7 columns, Day = 1 column): day header, all-day row, scrollable 24h body,
// overlap layout, now-line, click/drag-to-create, drag-to-move and resize.
import { addDays, addMinutes, format, isSameDay, startOfDay } from "date-fns";
import {
  useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState,
  type CSSProperties, type MouseEvent as ReactMouseEvent, type PointerEvent as ReactPointerEvent, type ReactNode,
} from "react";
import { cx, rectToAnchor, type Anchor } from "../../components/ui";
import { eventPalette, type EventPalette } from "../../lib/colors";
import { HOUR_PX, eventBounds, fmtRange, fmtTime, minutesOfDay, toDateKey, toRfc3339 } from "../../lib/dates";
import type { Calendar, CalendarEvent } from "../../lib/types";
import { eventColor, selectVisibleEvents, useApp } from "../../store/app";
import {
  DAY_MIN, SNAP_MIN, atMinutes, clamp, gmtLabel, hiddenPerColumn, initialScrollTop, layoutAllDay, layoutDay, snap,
  timedSegments, wallMinutes, type Segment,
} from "./layout";
import "./TimeGrid.css";

export type GridVariant = "week" | "day";

const GEOM = {
  week: { insetL: 4, insetR: 4, gap: 2 },
  day: { insetL: 4, insetR: 20, gap: 4 },
} as const;

const SHORT_PX = 34;
const ALLDAY_ROW = 24;
const ALLDAY_MAX_ROWS = 3;

export const canEditCalendar = (cal: Calendar | undefined) => !!cal && (cal.accessRole === "owner" || cal.accessRole === "writer");

/** Visible events (visible calendars + search) — memoized against the store slices. */
export function useVisibleEvents(): CalendarEvent[] {
  const events = useApp((s) => s.events);
  const calendars = useApp((s) => s.calendars);
  const searchQuery = useApp((s) => s.searchQuery);
  return useMemo(() => selectVisibleEvents({ events, calendars, searchQuery }), [events, calendars, searchQuery]);
}

export function usePaletteFor() {
  const calendars = useApp((s) => s.calendars);
  const dark = useApp((s) => s.resolvedTheme === "dark");
  const paletteKey = useApp((s) => s.paletteKey);
  return useMemo(() => {
    const map = new Map(calendars.map((c) => [c.id, c] as const));
    return {
      calendar: (e: CalendarEvent) => map.get(e.calendarId),
      palette: (e: CalendarEvent): EventPalette => eventPalette(eventColor(e, map.get(e.calendarId)), dark),
    };
    // paletteKey: event tints are mixed against the active palette's surface.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [calendars, dark, paletteKey]);
}

const paletteVars = (p: EventPalette): CSSProperties =>
  ({ "--ev-bg": p.bg, "--ev-bar": p.bar, "--ev-text": p.text } as CSSProperties);

/** Horizontal placement inside a day column for (col, cols, span). */
function hPlace(variant: GridVariant, col: number, cols: number, span: number): CSSProperties {
  const { insetL, insetR, gap } = GEOM[variant];
  const w = `((100% - ${insetL + insetR}px - ${(cols - 1) * gap}px) / ${cols})`;
  return {
    left: `calc(${insetL}px + ${w} * ${col} + ${col * gap}px)`,
    width: `calc(${w} * ${span} + ${(span - 1) * gap}px)`,
  };
}

const vPlace = (startMin: number, endMin: number) => {
  const top = (startMin / 60) * HOUR_PX + 1;
  const height = Math.max(((endMin - startMin) / 60) * HOUR_PX - 3, 18);
  return { top, height };
};

type Drag =
  | { kind: "create"; day: number; anchorMin: number; x0: number; y0: number; moved: boolean; lastX: number; lastY: number }
  | {
    kind: "move" | "resize"; ev: CalendarEvent; editable: boolean; downDay: number; downMin: number;
    origStart: Date; origEnd: Date; x0: number; y0: number; moved: boolean; el: HTMLElement; lastX: number; lastY: number;
  };

type Preview =
  | { kind: "create"; day: number; start: number; end: number }
  | { kind: "event"; id: string; start: Date; end: Date };

export interface TimeGridProps {
  variant: GridVariant;
  days: Date[];
  /** Replaces the default weekday/date header row (Day view). */
  header?: ReactNode;
  /** Event that is selected / has its popover open. */
  activeEventId?: string | null;
  /** Day view renders the active event solid (design 05). */
  solidActive?: boolean;
  onEventActivate(ev: CalendarEvent, anchor: Anchor): void;
  onEventOpen?(ev: CalendarEvent, anchor: Anchor): void;
  /** Called on mousedown in empty grid while something is open; return true to swallow the gesture. */
  onBackgroundPointerDown?(): boolean;
}

export function TimeGrid(props: TimeGridProps) {
  const { variant, days, header, activeEventId, solidActive, onEventActivate, onEventOpen, onBackgroundPointerDown } = props;
  const n = days.length;
  const now = useApp((s) => s.now);
  const composer = useApp((s) => s.composer);
  const openComposer = useApp((s) => s.openComposer);
  const openEditor = useApp((s) => s.openEditor);
  const moveEvent = useApp((s) => s.moveEvent);
  const goToDate = useApp((s) => s.goToDate);
  const visible = useVisibleEvents();
  const { calendar, palette } = usePaletteFor();

  const scrollRef = useRef<HTMLDivElement>(null);
  const colsRef = useRef<HTMLDivElement>(null);
  const dragRef = useRef<Drag | null>(null);
  const [preview, setPreview] = useState<Preview | null>(null);
  const [sbw, setSbw] = useState(0);
  const [alldayOpen, setAlldayOpen] = useState(false);

  const nowDate = new Date(now);
  const todayIdx = days.findIndex((d) => isSameDay(d, nowDate));
  const nowMin = minutesOfDay(nowDate);

  // ---- events with the in-flight drag applied ----
  const shown = useMemo(() => {
    if (preview?.kind !== "event") return visible;
    return visible.map((e) => (e.id === preview.id ? { ...e, start: toRfc3339(preview.start), end: toRfc3339(preview.end) } : e));
  }, [visible, preview]);

  const segments = useMemo(() => timedSegments(shown, days), [shown, days]);
  const placed = useMemo(() => {
    const out = new Map<string, ReturnType<typeof layoutDay>>();
    for (let d = 0; d < n; d++) {
      const items = segments.filter((s) => s.day === d).map((s) => ({ id: s.event.id, start: s.start, end: s.end }));
      out.set(String(d), layoutDay(items));
    }
    return out;
  }, [segments, n]);

  const allDay = useMemo(() => layoutAllDay(shown, days), [shown, days]);

  // ---- composer ghost (create mode) ----
  const ghost = useMemo(() => {
    if (composer?.mode !== "create") return null;
    const d = composer.draft;
    if (d.allDay) return { allDay: true as const, draft: d };
    const fake = { ...({} as CalendarEvent), id: "__ghost__", start: d.start, end: d.end, allDay: false } as CalendarEvent;
    return { allDay: false as const, draft: d, segs: timedSegments([fake], days) };
  }, [composer, days]);

  // ---- scrollbar compensation + initial scroll ----
  useLayoutEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    const measure = () => setSbw(el.offsetWidth - el.clientWidth);
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  useLayoutEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    el.scrollTop = initialScrollTop(todayIdx >= 0 ? nowMin : null, el.clientHeight, HOUR_PX);
    // only on mount / variant switch — navigation keeps the scroll position
  }, [variant]);

  // ---- pointer helpers ----
  const pointAt = useCallback((clientX: number, clientY: number) => {
    const r = colsRef.current!.getBoundingClientRect();
    const cw = r.width / n;
    const day = clamp(Math.floor((clientX - r.left) / cw), 0, n - 1);
    const min = clamp(((clientY - r.top) / HOUR_PX) * 60, 0, DAY_MIN);
    return { day, min, r, cw };
  }, [n]);

  const anchorFor = useCallback((day: number, startMin: number, endMin: number): Anchor => {
    const r = colsRef.current!.getBoundingClientRect();
    const cw = r.width / n;
    const { insetL, insetR } = GEOM[variant];
    const { top, height } = vPlace(startMin, endMin);
    return { x: r.left + day * cw + insetL, y: r.top + top, w: cw - insetL - insetR, h: height };
  }, [n, variant]);

  const livePreview = useRef<Preview | null>(null);
  const setPreviewBoth = useCallback((p: Preview | null) => { livePreview.current = p; setPreview(p); }, []);
  const applyMove = useCallback((clientX: number, clientY: number) => {
    const d = dragRef.current;
    if (!d) return;
    d.lastX = clientX; d.lastY = clientY;
    if (!d.moved && Math.abs(clientX - d.x0) + Math.abs(clientY - d.y0) > 3) d.moved = true;
    if (!d.moved) return;
    if (d.kind === "create") {
      const { min } = pointAt(clientX, clientY);
      const cur = snap(min, SNAP_MIN, "round");
      const start = cur >= d.anchorMin ? d.anchorMin : cur;
      const end = cur >= d.anchorMin ? Math.max(cur, d.anchorMin + SNAP_MIN) : d.anchorMin + SNAP_MIN;
      setPreviewBoth({ kind: "create", day: d.day, start, end: Math.min(end, DAY_MIN) });
      return;
    }
    if (!d.editable) return;
    const { day, min } = pointAt(clientX, clientY);
    if (d.kind === "move") {
      const dayDelta = variant === "week" ? day - d.downDay : 0;
      const delta = snap(min - d.downMin, SNAP_MIN, "round");
      if (!dayDelta && !delta) {
        setPreviewBoth({ kind: "event", id: d.ev.id, start: d.origStart, end: d.origEnd });
        return;
      }
      // Shift on the wall clock (DST-safe), keep the real duration.
      const start = atMinutes(addDays(startOfDay(d.origStart), dayDelta), wallMinutes(d.origStart) + delta);
      const end = new Date(start.getTime() + (d.origEnd.getTime() - d.origStart.getTime()));
      setPreviewBoth({ kind: "event", id: d.ev.id, start, end });
    } else {
      let end = atMinutes(days[variant === "week" ? day : d.downDay], snap(min, SNAP_MIN, "round"));
      const minEnd = addMinutes(d.origStart, SNAP_MIN);
      if (end < minEnd) end = minEnd;
      setPreviewBoth({ kind: "event", id: d.ev.id, start: d.origStart, end });
    }
  }, [pointAt, variant, days, setPreviewBoth]);

  // ---- drag session: window listeners are attached imperatively on pointerdown (no effect latency) ----
  const [dragging, setDragging] = useState(false);
  const finishRef = useRef<(e: PointerEvent) => void>(() => {});
  finishRef.current = (e: PointerEvent) => {
    const d = dragRef.current;
    const p = livePreview.current;
    if (!d) return;
    if (d.kind === "create") {
      let start: number, end: number;
      if (d.moved && p?.kind === "create") { start = p.start; end = p.end; }
      else {
        const { min } = pointAt(e.clientX, e.clientY);
        start = Math.min(snap(min, 30, "floor"), DAY_MIN - 60);
        end = start + 60;
      }
      openComposer(
        { start: toRfc3339(atMinutes(days[d.day], start)), end: toRfc3339(atMinutes(days[d.day], end)), allDay: false },
        anchorFor(d.day, start, end),
      );
      return;
    }
    if (d.moved && d.editable) {
      if (p?.kind === "event" && (p.start.getTime() !== d.origStart.getTime() || p.end.getTime() !== d.origEnd.getTime())) {
        void moveEvent(d.ev.id, toRfc3339(p.start), toRfc3339(p.end));
      }
      return;
    }
    if (!d.moved) onEventActivate(d.ev, rectToAnchor(d.el.getBoundingClientRect()));
  };
  const moveRef = useRef(applyMove);
  moveRef.current = applyMove;
  const stopRef = useRef<() => void>(() => {});

  const beginDrag = (d: Drag) => {
    stopRef.current();
    dragRef.current = d;
    setDragging(true);
    let raf = 0;
    const tick = () => {
      const cur = dragRef.current;
      const sc = scrollRef.current;
      if (cur && cur.moved && sc) {
        const r = sc.getBoundingClientRect();
        const edge = 28;
        let dy = 0;
        if (cur.lastY < r.top + edge) dy = -Math.ceil((r.top + edge - cur.lastY) / 3);
        else if (cur.lastY > r.bottom - edge) dy = Math.ceil((cur.lastY - (r.bottom - edge)) / 3);
        if (dy) { sc.scrollTop += clamp(dy, -18, 18); moveRef.current(cur.lastX, cur.lastY); }
      }
      raf = requestAnimationFrame(tick);
    };
    raf = requestAnimationFrame(tick);
    const onMove = (e: PointerEvent) => moveRef.current(e.clientX, e.clientY);
    const onUp = (e: PointerEvent) => {
      try { finishRef.current(e); } finally { stop(); }
    };
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape") { e.stopPropagation(); stop(); } };
    const stop = () => {
      cancelAnimationFrame(raf);
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
      window.removeEventListener("pointercancel", stop);
      window.removeEventListener("keydown", onKey, true);
      dragRef.current = null;
      stopRef.current = () => {};
      setDragging(false);
      setPreviewBoth(null);
    };
    stopRef.current = stop;
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
    window.addEventListener("pointercancel", stop);
    window.addEventListener("keydown", onKey, true);
  };
  useEffect(() => () => stopRef.current(), []);

  const onGridPointerDown = (e: ReactPointerEvent) => {
    if (e.button !== 0) return;
    // A composer is open: let its own outside-click logic decide (closes a clean draft, nudges an edited one)
    // on the mousedown that follows — never discard the draft from here.
    if (useApp.getState().composer) return;
    if (onBackgroundPointerDown?.()) return;
    const { day, min } = pointAt(e.clientX, e.clientY);
    beginDrag({ kind: "create", day, anchorMin: snap(min, SNAP_MIN, "floor"), x0: e.clientX, y0: e.clientY, moved: false, lastX: e.clientX, lastY: e.clientY });
  };

  const onEventPointerDown = (e: ReactPointerEvent<HTMLElement>, seg: Segment, mode: "move" | "resize") => {
    if (e.button !== 0) return;
    e.stopPropagation();
    if (useApp.getState().composer) return; // see onGridPointerDown
    const ev = visible.find((x) => x.id === seg.event.id) ?? seg.event;
    const { start, end } = eventBounds(ev);
    const { day, min } = pointAt(e.clientX, e.clientY);
    const block = (e.currentTarget.closest(".tg-ev") as HTMLElement | null) ?? e.currentTarget;
    beginDrag({
      kind: mode, ev, editable: canEditCalendar(calendar(ev)), downDay: day, downMin: min,
      origStart: start, origEnd: end, x0: e.clientX, y0: e.clientY, moved: false, el: block, lastX: e.clientX, lastY: e.clientY,
    });
  };

  const openEvent = (ev: CalendarEvent, el: HTMLElement) => {
    const anchor = rectToAnchor(el.getBoundingClientRect());
    if (onEventOpen) onEventOpen(ev, anchor);
    else openEditor(ev.id, anchor);
  };

  // ---- all-day row ----
  const collapsedRows = allDay.rowCount > ALLDAY_MAX_ROWS && !alldayOpen;
  const shownRows = collapsedRows ? ALLDAY_MAX_ROWS - 1 : allDay.rowCount;
  const hidden = collapsedRows ? hiddenPerColumn(allDay.bars, n, shownRows) : [];
  const ghostAllDay = ghost?.allDay ? layoutAllDay([{ ...({} as CalendarEvent), id: "__ghost__", title: ghost.draft.title, start: ghost.draft.start, end: ghost.draft.end, allDay: true } as CalendarEvent], days).bars[0] : null;
  const rowsForHeight = Math.max(collapsedRows ? ALLDAY_MAX_ROWS : allDay.rowCount, ghostAllDay ? (collapsedRows ? ALLDAY_MAX_ROWS : allDay.rowCount) + 1 : 0, 1);
  const showAllDayRow = variant === "week" || allDay.bars.length > 0 || !!ghostAllDay;
  const alldayHeight = 4 + rowsForHeight * ALLDAY_ROW + 2;

  // Whether a composer was open when this all-day gesture began: its mousedown dismiss (close or nudge)
  // already handled the click, so it must not also open a new composer / discard the draft.
  const composerAtDown = useRef(false);
  const onAllDayPointerDown = () => { composerAtDown.current = !!useApp.getState().composer; };
  const onAllDayClick = (e: ReactMouseEvent<HTMLDivElement>) => {
    const hadComposer = composerAtDown.current;
    composerAtDown.current = false;
    if (e.target !== e.currentTarget) return;
    if (hadComposer || useApp.getState().composer) return;
    if (onBackgroundPointerDown?.()) return;
    const r = e.currentTarget.getBoundingClientRect();
    const cw = r.width / n;
    const day = clamp(Math.floor((e.clientX - r.left) / cw), 0, n - 1);
    openComposer(
      { allDay: true, start: toDateKey(days[day]), end: toDateKey(addDays(days[day], 1)) },
      { x: r.left + day * cw + 4, y: r.top + 4, w: cw - 8, h: 22 },
    );
  };

  const tz = gmtLabel(days[0] ?? nowDate);
  const gridCols: CSSProperties = { gridTemplateColumns: `var(--gutter-w) repeat(${n}, minmax(0, 1fr))` };

  return (
    <div className={cx("tg", `tg--${variant}`, dragging && preview && "tg--dragging")}>
      <div className="tg-head" style={{ paddingRight: sbw }}>
        <div className="tg-head__row" style={gridCols}>
          <div className="tg-head__tz">{tz}</div>
          {header ?? days.map((d, i) => {
            const today = i === todayIdx;
            const weekend = d.getDay() === 0 || d.getDay() === 6;
            return (
              <div key={i} className={cx("tg-dh", today && "tg-dh--today", weekend && "tg-dh--weekend")}>
                <div className="tg-dh__wd">{format(d, "EEE").toUpperCase()}</div>
                <button className="tg-dh__num" title={format(d, "EEEE, MMMM d")} onClick={() => goToDate(d, "day")}>{format(d, "d")}</button>
              </div>
            );
          })}
        </div>
        {showAllDayRow && (
          <div className="tg-allday" style={{ ...gridCols, height: alldayHeight }}>
            <div className="tg-allday__label">
              all-day
              {allDay.rowCount > ALLDAY_MAX_ROWS && (
                <button className="tg-allday__toggle" onClick={() => setAlldayOpen((v) => !v)}>{alldayOpen ? "less" : "more"}</button>
              )}
            </div>
            <div className="tg-allday__lane" style={{ gridColumn: `2 / span ${n}` }} onPointerDown={onAllDayPointerDown} onClick={onAllDayClick}>
              {todayIdx >= 0 && variant === "week" && <div className="tg-allday__today" style={{ left: `${(todayIdx / n) * 100}%`, width: `${100 / n}%` }} />}
              {allDay.bars.filter((b) => b.row < shownRows).map((b) => {
                const p = palette(b.event);
                const declined = b.event.selfResponse === "declined";
                const tentative = b.event.selfResponse === "needsAction" || b.event.selfResponse === "tentative";
                return (
                  <button
                    key={b.event.id}
                    data-event-id={b.event.id}
                    className={cx("tg-adbar", declined && "tg-adbar--declined", tentative && "tg-adbar--tentative", activeEventId === b.event.id && "tg-adbar--active",
                      b.clippedStart && "tg-adbar--clip-s", b.clippedEnd && "tg-adbar--clip-e")}
                    style={{
                      ...paletteVars(p),
                      left: `calc(${(b.startCol / n) * 100}% + 4px)`,
                      width: `calc(${((b.endCol - b.startCol) / n) * 100}% - 8px)`,
                      top: 4 + b.row * ALLDAY_ROW,
                    }}
                    title={b.event.title}
                    onClick={(e) => onEventActivate(b.event, rectToAnchor(e.currentTarget.getBoundingClientRect()))}
                    onDoubleClick={(e) => openEvent(b.event, e.currentTarget)}
                  >
                    <span className="tg-adbar__title">{b.event.title || "(No title)"}</span>
                  </button>
                );
              })}
              {collapsedRows && hidden.map((count, c) => count > 0 && (
                <button key={`more-${c}`} className="tg-allday__more"
                  style={{ left: `calc(${(c / n) * 100}% + 4px)`, width: `calc(${100 / n}% - 8px)`, top: 4 + shownRows * ALLDAY_ROW }}
                  onClick={() => setAlldayOpen(true)}>
                  +{count} more
                </button>
              ))}
              {ghostAllDay && (
                <div className="tg-adbar tg-adbar--ghost"
                  style={{
                    left: `calc(${(ghostAllDay.startCol / n) * 100}% + 4px)`,
                    width: `calc(${((ghostAllDay.endCol - ghostAllDay.startCol) / n) * 100}% - 8px)`,
                    top: 4 + (rowsForHeight - 1) * ALLDAY_ROW,
                  }}>
                  <span className="tg-adbar__title">{ghost?.draft.title || "New event"}</span>
                </div>
              )}
            </div>
          </div>
        )}
      </div>

      <div className="tg-body" ref={scrollRef}>
        <div className="tg-cap" aria-hidden><span /></div>
        <div className="tg-canvas" style={{ height: 24 * HOUR_PX }}>
          <div className="tg-gutter">
            {Array.from({ length: 23 }, (_, i) => i + 1).map((h) => {
              const y = h * HOUR_PX;
              const nearNow = todayIdx >= 0 && Math.abs(y - (nowMin / 60) * HOUR_PX) < 13;
              return (
                <div key={h} className="tg-hour" style={{ top: y - 7, opacity: nearNow ? 0 : undefined }}>
                  {fmtTime(new Date(2000, 0, 1, h), true)}
                </div>
              );
            })}
            {todayIdx >= 0 && <div className="tg-now-pill" style={{ top: (nowMin / 60) * HOUR_PX - 8 }}>{format(nowDate, "h:mm")}</div>}
          </div>

          <div className="tg-cols" ref={colsRef} style={{ gridTemplateColumns: `repeat(${n}, minmax(0, 1fr))` }} onPointerDown={onGridPointerDown}>
            {Array.from({ length: 23 }, (_, i) => (
              <div key={i} className="tg-line" style={{ top: (i + 1) * HOUR_PX }} />
            ))}
            {days.map((d, di) => {
              const segs = segments.filter((s) => s.day === di);
              const lay = placed.get(String(di))!;
              return (
                <div key={di} className={cx("tg-col", di === todayIdx && "tg-col--today")}>
                  {segs.map((s) => {
                    const pl = lay.get(s.event.id) ?? { col: 0, cols: 1, span: 1 };
                    const { top, height } = vPlace(s.start, s.end);
                    const cal = calendar(s.event);
                    return (
                      <EventBlock
                        key={s.event.id}
                        seg={s}
                        variant={variant}
                        palette={palette(s.event)}
                        editable={canEditCalendar(cal)}
                        active={activeEventId === s.event.id}
                        solid={!!solidActive && activeEventId === s.event.id}
                        dragging={preview?.kind === "event" && preview.id === s.event.id}
                        style={{ top, height, ...hPlace(variant, pl.col, pl.cols, pl.span) }}
                        height={height}
                        onPointerDown={(e, mode) => onEventPointerDown(e, s, mode)}
                        onDoubleClick={(el) => openEvent(s.event, el)}
                      />
                    );
                  })}
                  {preview?.kind === "create" && preview.day === di && (
                    <GhostBlock variant={variant} day={d} start={preview.start} end={preview.end} title="" />
                  )}
                  {!preview && ghost && !ghost.allDay && ghost.segs.filter((s) => s.day === di).map((s) => (
                    <GhostBlock key="g" variant={variant} day={d} start={s.start} end={s.end} title={ghost.draft.title} fullStart={ghost.draft.start} fullEnd={ghost.draft.end} />
                  ))}
                </div>
              );
            })}
            {todayIdx >= 0 && (
              <div className="tg-now" style={{
                top: (nowMin / 60) * HOUR_PX - 1,
                left: variant === "week" ? `${(todayIdx / n) * 100}%` : 0,
                width: variant === "week" ? `${100 / n}%` : "100%",
              }}>
                <span className="tg-now__dot" />
              </div>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}

function EventBlock({ seg, variant, palette, editable, active, solid, dragging, style, height, onPointerDown, onDoubleClick }: {
  seg: Segment; variant: GridVariant; palette: EventPalette; editable: boolean; active: boolean; solid: boolean; dragging: boolean;
  style: CSSProperties; height: number;
  onPointerDown(e: ReactPointerEvent<HTMLElement>, mode: "move" | "resize"): void;
  onDoubleClick(el: HTMLElement): void;
}) {
  const e = seg.event;
  const { start, end } = eventBounds(e);
  const declined = e.selfResponse === "declined";
  const tentative = e.selfResponse === "needsAction" || e.selfResponse === "tentative";
  const short = height < SHORT_PX;
  const title = e.title || "(No title)";
  const range = fmtRange(start, end);
  const meta = variant === "day" && e.location ? `${range} · ${e.location}` : range;
  const shortTime = variant === "week" ? format(start, "h:mm") : range;
  return (
    <div
      data-event-id={e.id}
      className={cx("tg-ev", `tg-ev--${variant}`, short && "tg-ev--short", declined && "tg-ev--declined", tentative && "tg-ev--tentative",
        active && !solid && "tg-ev--active", solid && "tg-ev--solid", dragging && "tg-ev--dragging", editable && "tg-ev--editable",
        !seg.isStart && "tg-ev--cont-top", !seg.isEnd && "tg-ev--cont-bottom")}
      style={{ ...style, ...paletteVars(palette) }}
      title={`${title}\n${range}${e.location ? `\n${e.location}` : ""}`}
      onPointerDown={(ev) => onPointerDown(ev, "move")}
      onDoubleClick={(ev) => onDoubleClick(ev.currentTarget)}
    >
      <div className="tg-ev__body">
        {short ? (
          <div className="tg-ev__line">
            <span className="tg-ev__title">{title}</span>
            <span className="tg-ev__time">{shortTime}</span>
          </div>
        ) : (
          <>
            <div className="tg-ev__title">{title}</div>
            <div className="tg-ev__time">{meta}</div>
            {variant === "week" && e.location && height > 60 && <div className="tg-ev__time tg-ev__loc">{e.location}</div>}
          </>
        )}
      </div>
      {solid && height >= 30 && <span className="tg-ev__grip" />}
      {editable && seg.isEnd && (
        <div className="tg-ev__resize" onPointerDown={(ev) => onPointerDown(ev, "resize")} />
      )}
    </div>
  );
}

function GhostBlock({ variant, day, start, end, title, fullStart, fullEnd }: {
  variant: GridVariant; day: Date; start: number; end: number; title: string; fullStart?: string; fullEnd?: string;
}) {
  const { top, height } = vPlace(start, end);
  const s = fullStart ? new Date(fullStart) : atMinutes(day, start);
  const e = fullEnd ? new Date(fullEnd) : atMinutes(day, end);
  const short = height < SHORT_PX;
  return (
    <div className={cx("tg-ghost", short && "tg-ghost--short")} style={{ top, height, ...hPlace(variant, 0, 1, 1) }}>
      <span className="tg-ghost__title">{title || "New event"}</span>
      <span className="tg-ghost__time">{fmtRange(s, e)}</span>
    </div>
  );
}
