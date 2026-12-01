// OWNER: events agent. Renders store.composer (quick-create / edit popover). Mounted once by AppShell.
import {
  Bell, CalendarBlank, CaretDown, Clock, Globe, LockSimple, MapPin, Repeat, TextAlignLeft, Trash, Users, VideoCamera, X,
} from "@phosphor-icons/react";
import { addMinutes, differenceInMinutes, isSameDay } from "date-fns";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import {
  Avatar, Button, Floating, Menu, Sheet, SelectButton, Toggle, cx, rectToAnchor,
  type Anchor, type MenuEntry,
} from "../../components/ui";
import type { EventDraft } from "../../lib/types";
import { useApp, type ComposerState } from "../../store/app";
import { isReadOnly } from "../inspector/EventDetails";
import { fmtDuration, fmtHM, fmtReminder, rruleToText } from "../inspector/format";
import { nestedOverlayOpen } from "../inspector/overlayGuard";
import { DatePicker } from "./DatePicker";
import {
  COMMON_ZONES, LOCAL_TZ, currentRepeat, draftBounds, firstDay, fixRange, fmtPillDate, lastDay, repeatOptions, safeTz,
  timeOfDay, tzCity, tzOffsetLabel, wallDay, wallMinutes, wallParts, withAllDay, withDate, withDuration, withLastDay, withRule,
  withStartMinutes, withTimeZone,
} from "./draftTime";
import { GuestsInput } from "./GuestsInput";
import "./composer.css";

export function Composer() {
  const composer = useApp((s) => s.composer);
  if (!composer) return null;
  const a = composer.anchor;
  const key = `${composer.mode}:${composer.eventId ?? ""}:${a ? `${Math.round(a.x)},${Math.round(a.y)}` : "sheet"}`;
  return <ComposerShell key={key} composer={composer} />;
}

function ComposerShell({ composer }: { composer: ComposerState }) {
  const close = useApp((s) => s.closeComposer);
  const initial = useRef(JSON.stringify(composer.draft));
  const [nudge, setNudge] = useState(0);
  const dirty = JSON.stringify(composer.draft) !== initial.current;

  // Outside click: close when untouched; when edited, keep it open and nudge (like a macOS sheet).
  const onOutside = useCallback(() => {
    if (nestedOverlayOpen()) return;
    if (dirty) setNudge((n) => n + 1);
    else close();
  }, [dirty, close]);

  // Escape closes the composer — but a nested menu/date picker gets the first Escape. Runs in the capture
  // phase and marks the event handled so the shell's global Escape (deselect etc.) doesn't also fire.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || e.defaultPrevented) return;
      e.preventDefault();
      if (nestedOverlayOpen()) return; // the nested overlay's own dismiss closes it
      close();
    };
    document.addEventListener("keydown", onKey, true);
    return () => document.removeEventListener("keydown", onKey, true);
  }, [close]);

  // Floating/Sheet dismiss: ignore Escape there (handled above) by routing everything through onOutside,
  // and filtering key events: useDismiss calls onClose for both, so distinguish via a flag.
  const lastKeyEsc = useRef(false);
  useEffect(() => {
    const down = (e: KeyboardEvent) => { lastKeyEsc.current = e.key === "Escape"; };
    const mouse = () => { lastKeyEsc.current = false; };
    document.addEventListener("keydown", down, true);
    document.addEventListener("mousedown", mouse, true);
    return () => { document.removeEventListener("keydown", down, true); document.removeEventListener("mousedown", mouse, true); };
  }, []);
  const onDismiss = useCallback(() => { if (!lastKeyEsc.current) onOutside(); }, [onOutside]);

  if (composer.anchor) {
    return (
      <Floating anchor={composer.anchor} placement="right" gap={10} className="cmp-float" onClose={onDismiss}>
        <ComposerCard composer={composer} anchor={composer.anchor} nudge={nudge} />
      </Floating>
    );
  }
  return (
    <Sheet width={440} onClose={onDismiss}>
      <ComposerCard composer={composer} anchor={null} nudge={nudge} />
    </Sheet>
  );
}

/** Keeps the floating card on screen as it grows, and points a caret at the anchor. */
function useFit(cardRef: React.RefObject<HTMLDivElement | null>, anchor: Anchor | null) {
  const [fit, setFit] = useState<{ shift: number; caret: null | { side: "left" | "right"; y: number } }>({ shift: 0, caret: null });
  useLayoutEffect(() => {
    const card = cardRef.current;
    const host = card?.parentElement;
    if (!card || !host || !anchor) return;
    let raf = 0;
    const measure = () => {
      const hr = host.getBoundingClientRect();
      if (hr.top < -1000) { raf = requestAnimationFrame(measure); return; } // Floating not positioned yet
      const h = card.offsetHeight;
      const vh = window.innerHeight, m = 8;
      let shift = 0;
      if (hr.top + h > vh - m) shift = Math.max(m - hr.top, vh - m - hr.top - h);
      const top = hr.top + shift;
      const cy = anchor.y + anchor.h / 2 - top;
      let caret: { side: "left" | "right"; y: number } | null = null;
      if (cy > 18 && cy < h - 18) {
        if (hr.left >= anchor.x + anchor.w - 2) caret = { side: "left", y: cy };
        else if (hr.left + card.offsetWidth <= anchor.x + 2) caret = { side: "right", y: cy };
      }
      setFit((f) => (f.shift === shift && f.caret?.side === caret?.side && f.caret?.y === caret?.y ? f : { shift, caret }));
    };
    measure();
    const ro = new ResizeObserver(() => measure());
    ro.observe(card);
    window.addEventListener("resize", measure);
    return () => { cancelAnimationFrame(raf); ro.disconnect(); window.removeEventListener("resize", measure); };
  }, [cardRef, anchor]);
  return fit;
}

type Pop =
  | { kind: "date" | "lastDay" | "start" | "end" | "tz" | "cal" | "delete"; anchor: Anchor }
  | null;

function ComposerCard({ composer, anchor, nudge }: { composer: ComposerState; anchor: Anchor | null; nudge: number }) {
  const { draft, mode, eventId } = composer;
  const update = useApp((s) => s.updateComposerDraft);
  const save = useApp((s) => s.saveComposer);
  const deleteEvent = useApp((s) => s.deleteEvent);
  const calendars = useApp((s) => s.calendars);
  const accounts = useApp((s) => s.accounts);
  const existing = useApp((s) => (eventId ? s.events.find((e) => e.id === eventId) : undefined));

  const cardRef = useRef<HTMLDivElement>(null);
  const titleRef = useRef<HTMLInputElement>(null);
  const fit = useFit(cardRef, anchor);
  const [pop, setPop] = useState<Pop>(null);
  const popClosedAt = useRef(0);
  const [saving, setSaving] = useState(false);
  const [more, setMore] = useState(false);
  const [opened, setOpened] = useState<Record<string, boolean>>({});
  const timedMemory = useRef<{ startMin: number; dur: number } | null>(null);
  /** Editing one occurrence of a series: its repeat rule is read-only here. */
  const seriesLocked = mode === "edit" && existing?.recurringEventId != null;

  // Timed drafts are shown and edited in the draft's own zone (start/end are instants).
  const tz = safeTz(draft.timeZone);
  const { start, end } = draftBounds(draft);
  const durMin = differenceInMinutes(end, start);
  const first = firstDay(draft, tz);
  const last = lastDay(draft, tz);
  const startMin = wallMinutes(start, tz);
  const endWall = wallParts(end, tz);

  useEffect(() => {
    const id = requestAnimationFrame(() => {
      const el = titleRef.current;
      if (!el) return;
      el.focus();
      const n = el.value.length;
      el.setSelectionRange(n, n);
    });
    return () => cancelAnimationFrame(id);
  }, []);

  // Shake when an outside click was ignored because of unsaved edits.
  useEffect(() => {
    if (!nudge || !cardRef.current) return;
    cardRef.current.animate(
      [{ transform: `translate(0, ${fit.shift}px)` }, { transform: `translate(-6px, ${fit.shift}px)` }, { transform: `translate(5px, ${fit.shift}px)` },
        { transform: `translate(-3px, ${fit.shift}px)` }, { transform: `translate(0, ${fit.shift}px)` }],
      { duration: 280, easing: "ease-out" },
    );
  }, [nudge]);

  const openPop = (kind: NonNullable<Pop>["kind"], el: HTMLElement) => {
    if (Date.now() - popClosedAt.current < 250 && pop === null) return; // the mousedown that closed it
    setPop((p) => (p?.kind === kind ? null : { kind, anchor: rectToAnchor(el.getBoundingClientRect()) }));
  };
  // A popover closed by a mousedown on its own trigger must not reopen on the click that follows.
  const lastDown = useRef(0);
  useEffect(() => {
    const onDown = () => { lastDown.current = Date.now(); };
    document.addEventListener("mousedown", onDown, true);
    return () => document.removeEventListener("mousedown", onDown, true);
  }, []);
  const closePop = () => {
    if (Date.now() - lastDown.current < 100) popClosedAt.current = Date.now();
    setPop(null);
  };

  const patch = (p: Partial<EventDraft>) => update(p);

  const setDay = (d: Date) => {
    const t = withDate(draft, d, tz);
    const rk = currentRepeat(draft.recurrence, first);
    const p: Partial<EventDraft> = { ...t };
    // An occurrence's rule belongs to the series: never touch it (the backend refuses recurrence changes on instances).
    if (!seriesLocked && rk !== "none" && rk !== "custom") {
      const opt = repeatOptions(d).find((o) => o.key === rk);
      p.recurrence = withRule(draft.recurrence, opt?.rule ?? null);
    }
    patch(p);
  };

  const onSave = async () => {
    if (saving) return;
    const cur = useApp.getState().composer?.draft ?? draft;
    const fix = fixRange(cur, safeTz(cur.timeZone));
    if (fix) patch(fix);
    setSaving(true);
    try { await save(); } finally { setSaving(false); }
  };

  const onKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) { e.preventDefault(); void onSave(); }
  };

  // ---------- menus ----------
  const startEntries = useMemo<MenuEntry[]>(() => {
    const cur = startMin;
    const mins = Array.from({ length: 96 }, (_, i) => i * 15);
    if (!mins.includes(cur)) { mins.push(cur); mins.sort((a, b) => a - b); }
    return mins.map((m) => ({
      key: `s${m}`, label: fmtHM(timeOfDay(m)), selected: m === cur,
      onSelect: () => patch(withStartMinutes(draft, m, tz)),
    }));
  }, [draft.start, draft.end, tz]);
  const endEntries = useMemo<MenuEntry[]>(() => {
    const durs = Array.from({ length: 96 }, (_, i) => (i + 1) * 15);
    if (durMin > 0 && !durs.includes(durMin)) { durs.push(durMin); durs.sort((a, b) => a - b); }
    return durs.map((m) => {
      const t = addMinutes(start, m);
      return {
        key: `e${m}`, label: fmtHM(timeOfDay(wallMinutes(t, tz))), selected: m === durMin,
        hint: <span className="cmp-dur">({fmtDuration(m)}){!isSameDay(wallDay(t, tz), first) && " · next day"}</span>,
        onSelect: () => patch(withDuration(draft, m, tz)),
      };
    });
  }, [draft.start, draft.end, tz]);

  const tzEntries: MenuEntry[] = useMemo(() => {
    const zones = [LOCAL_TZ, ...(tz !== LOCAL_TZ ? [tz] : []), ...COMMON_ZONES.filter((z) => z !== LOCAL_TZ && z !== tz)];
    return [
      { key: "h", section: "Event time zone" },
      ...zones.map((z) => ({
        key: z,
        label: <>{tzCity(z)}{z === LOCAL_TZ && <span className="cmp-muted"> · current</span>}</>,
        hint: <span className="cmp-dur">{tzOffsetLabel(z, start)}</span>,
        selected: z === tz,
        onSelect: () => patch(withTimeZone(draft, tz, z)),
      })),
    ];
  }, [tz, draft.start, draft.end, draft.allDay]);

  const calendar = calendars.find((c) => c.id === draft.calendarId);
  const calAccount = accounts.find((a) => a.id === calendar?.accountId);
  const calEntries: MenuEntry[] = useMemo(() => {
    const out: MenuEntry[] = [];
    accounts.forEach((acc, i) => {
      const cals = calendars.filter((c) => c.accountId === acc.id);
      if (!cals.length) return;
      if (i > 0 && out.length) out.push({ key: `sep${acc.id}`, separator: true });
      out.push({ key: `h${acc.id}`, section: <><Avatar name={acc.email.split("@")[1]?.split(".")[0] || acc.name || acc.email} color={acc.color} src={acc.pictureUrl} size={16} />{acc.email}</> });
      for (const c of cals) {
        const ro = isReadOnly(c);
        out.push({
          key: c.id,
          disabled: ro,
          selected: c.id === draft.calendarId,
          icon: <span className={cx("cmp-dot", ro && "cmp-dot--faded")} style={{ background: c.color }} />,
          label: ro ? <>{c.name}<span className="cmp-muted"> · read only</span></> : <span className={cx(c.id === draft.calendarId && "cmp-strong")}>{c.name}</span>,
          hint: ro ? <LockSimple size={12} color="var(--text-faint)" /> : undefined,
          onSelect: () => patch({ calendarId: c.id }),
        });
      }
    });
    return out;
  }, [accounts, calendars, draft.calendarId]);

  // RRULEs expand in the event's zone, so BYDAY/BYMONTHDAY come from the start's day in `tz`.
  const seriesRepeat = seriesLocked
    ? rruleToText(existing?.recurrence?.length ? existing.recurrence : draft.recurrence ?? [], first) ?? "Repeating event"
    : null;
  const repeatKey = currentRepeat(draft.recurrence, first);
  const repeatOpts = repeatOptions(first);
  const customRepeat = repeatKey === "custom" ? rruleToText(draft.recurrence ?? [], first) : null;
  const repeatEntries: MenuEntry[] = [
    ...repeatOpts.map((o) => ({ key: o.key, label: o.label, selected: o.key === repeatKey, onSelect: () => patch({ recurrence: withRule(draft.recurrence, o.rule) }) })),
    ...(customRepeat ? [{ key: "custom", label: customRepeat, selected: true }] : []),
  ];
  const repeatLabel = customRepeat ?? repeatOpts.find((o) => o.key === repeatKey)?.label ?? "Does not repeat";

  const reminderChoices: { key: string; label: string; value: number[] | null }[] = [
    { key: "default", label: "Default reminders", value: null },
    { key: "none", label: "No reminder", value: [] },
    ...[0, 5, 10, 15, 30, 60, 1440].map((m) => ({ key: `r${m}`, label: fmtReminder(m), value: [m] })),
  ];
  const remKey = draft.reminderMinutes == null ? "default" : draft.reminderMinutes.length === 0 ? "none" : `r${draft.reminderMinutes[0]}`;
  const remLabel = reminderChoices.find((r) => r.key === remKey)?.label
    ?? (draft.reminderMinutes ?? []).map(fmtReminder).join(", ");

  const show = (k: string, hasValue: boolean) => more || hasValue || !!opened[k];
  const open = (k: string) => setOpened((o) => ({ ...o, [k]: true }));

  const toggleAllDay = (on: boolean) => {
    if (on && !draft.allDay) timedMemory.current = { startMin, dur: Math.max(15, durMin) };
    patch(withAllDay(draft, on, timedMemory.current, tz));
  };

  const style: React.CSSProperties = anchor ? { transform: fit.shift ? `translateY(${fit.shift}px)` : undefined } : {};

  return (
    <div ref={cardRef} className={cx("cmp", anchor ? "cmp--float" : "cmp--sheet")} style={style} onKeyDown={onKeyDown}
      role="dialog" aria-label={mode === "edit" ? "Edit event" : "New event"}>
      {fit.caret && anchor && <span className={cx("cmp-caret", `cmp-caret--${fit.caret.side}`)} style={{ top: fit.caret.y - 6 }} />}

      {mode === "edit" && (
        <div className="cmp-head">
          <span className="cmp-head__title">Edit event</span>
          <Button variant="ghost" className="cmp-head__del" icon={<Trash size={14} />}
            onClick={(e) => openPop("delete", e.currentTarget)}>Delete</Button>
        </div>
      )}

      <input
        ref={titleRef}
        className="cmp-title"
        placeholder="Add title"
        value={draft.title}
        onChange={(e) => patch({ title: e.target.value })}
        onKeyDown={(e) => { if (e.key === "Enter" && !e.nativeEvent.isComposing) { e.preventDefault(); void onSave(); } }}
        aria-label="Title"
        spellCheck={false}
      />

      <div className="cmp-body">
        <Line icon={<Clock size={17} />}>
          <div className="cmp-when-col">
            <div className="cmp-when">
              <button type="button" className={cx("cmp-pill", pop?.kind === "date" && "cmp-pill--on")} onClick={(e) => openPop("date", e.currentTarget)}>
                {fmtPillDate(first)}
              </button>
              {draft.allDay ? (
                <>
                  <span className="cmp-dash">–</span>
                  <button type="button" className={cx("cmp-pill", pop?.kind === "lastDay" && "cmp-pill--on")} onClick={(e) => openPop("lastDay", e.currentTarget)}>
                    {fmtPillDate(last)}
                  </button>
                </>
              ) : (
                <>
                  <span className="cmp-sep-dot" />
                  <button type="button" className={cx("cmp-pill", pop?.kind === "start" && "cmp-pill--on")} onClick={(e) => openPop("start", e.currentTarget)}>
                    {fmtHM(timeOfDay(startMin))}
                  </button>
                  <span className="cmp-dash">–</span>
                  <button type="button" className={cx("cmp-pill", pop?.kind === "end" && "cmp-pill--on")} onClick={(e) => openPop("end", e.currentTarget)}
                    title={`${fmtDuration(Math.max(0, durMin))}`}>
                    {fmtHM(timeOfDay(endWall.h * 60 + endWall.mi))}
                    {!isSameDay(wallDay(end, tz), first) && !(durMin <= 1440 && endWall.h === 0 && endWall.mi === 0) && <span className="cmp-plus">+1</span>}
                  </button>
                </>
              )}
            </div>
            {!draft.allDay && tz !== LOCAL_TZ && (
              <div className="cmp-localhint">{fmtPillDate(start)} · {fmtHM(start)} – {fmtHM(end)} your time</div>
            )}
          </div>
        </Line>

        <Line>
          <div className="cmp-allday">
            <div className="cmp-allday__label">
              <Toggle on={draft.allDay} onChange={toggleAllDay} label="All day" />
              <span onClick={() => toggleAllDay(!draft.allDay)}>All day</span>
            </div>
            {!draft.allDay && (
              <button type="button" className="cmp-tz" onClick={(e) => openPop("tz", e.currentTarget)} title={`${tz} (${tzOffsetLabel(tz, start)})`}>
                <Globe size={14} />
                {tz === LOCAL_TZ ? "Time zone" : `${tzCity(tz)} ${tzOffsetLabel(tz, start)}`}
              </button>
            )}
          </div>
        </Line>

        <Line icon={<Repeat size={17} />}>
          {seriesRepeat != null ? (
            <span className="cmp-repeat-locked" title="Change the repeat rule for the whole series in Google Calendar">
              <span className="cmp-repeat-locked__text">{seriesRepeat}</span>
              <LockSimple size={12} className="cmp-repeat-locked__icon" aria-hidden />
            </span>
          ) : (
            <SelectButton className="cmp-select" entries={repeatEntries} width={250}>{repeatLabel}</SelectButton>
          )}
        </Line>

        <Line icon={<CalendarBlank size={17} />}>
          <button type="button" className={cx("cmp-cal", pop?.kind === "cal" && "cmp-cal--open", !calendar && "cmp-cal--empty")}
            onClick={(e) => openPop("cal", e.currentTarget)} aria-haspopup="menu">
            {calendar ? (
              <>
                <span className="cmp-dot" style={{ background: calendar.color }} />
                <span className="cmp-cal__name">{calendar.name}</span>
                {calAccount && <span className="cmp-cal__acct">{calAccount.email}</span>}
              </>
            ) : <span className="cmp-cal__name">Choose a calendar</span>}
            <CaretDown size={12} className="cmp-cal__caret" />
          </button>
        </Line>

        <div className="cmp-divider" />

        <div className="cmp-opts">
          {show("guests", !!draft.attendees?.length) ? (
            <Line icon={<Users size={17} />} align="start" className="cmp-line--field">
              <GuestsInput value={draft.attendees ?? []} onChange={(v) => patch({ attendees: v })} autoFocus={!!opened.guests && !more} />
            </Line>
          ) : (
            <AddRow icon={<Users size={17} />} label="Add guests" onClick={() => open("guests")} />
          )}

          {existing?.meetUrl ? (
            <Line icon={<VideoCamera size={17} />}>
              <div className="cmp-meet">
                <span className="cmp-meet__on">Google Meet</span>
                <span className="cmp-muted cmp-ellipsis">{existing.meetUrl.replace(/^https?:\/\//, "")}</span>
              </div>
            </Line>
          ) : draft.addMeet ? (
            <Line icon={<VideoCamera size={17} />}>
              <div className="cmp-meet">
                <span className="cmp-meet__on">Google Meet video conferencing added</span>
                <button type="button" className="ui-icon-btn cmp-meet__x" aria-label="Remove Google Meet" onClick={() => patch({ addMeet: false })}><X size={13} /></button>
              </div>
            </Line>
          ) : (
            <AddRow icon={<VideoCamera size={17} />} label="Add Google Meet video conferencing" onClick={() => patch({ addMeet: true })} />
          )}

          {show("location", !!draft.location) ? (
            <Line icon={<MapPin size={17} />} className="cmp-line--field">
              <input className="ui-input cmp-input" placeholder="Add location" value={draft.location ?? ""}
                autoFocus={!!opened.location && !more} onChange={(e) => patch({ location: e.target.value || null })} />
            </Line>
          ) : (
            <AddRow icon={<MapPin size={17} />} label="Add location" onClick={() => open("location")} />
          )}

          {show("description", !!draft.description) ? (
            <Line icon={<TextAlignLeft size={17} />} align="start" className="cmp-line--field">
              <textarea className="ui-input cmp-textarea" placeholder="Add description" rows={3} value={draft.description ?? ""}
                autoFocus={!!opened.description && !more} onChange={(e) => patch({ description: e.target.value || null })} />
            </Line>
          ) : (
            <AddRow icon={<TextAlignLeft size={17} />} label="Add description" onClick={() => open("description")} />
          )}

          {more && (
            <Line icon={<Bell size={17} />}>
              <SelectButton className="cmp-select" width={220} entries={reminderChoices.map((r) => ({
                key: r.key, label: r.label, selected: r.key === remKey, onSelect: () => patch({ reminderMinutes: r.value }),
              }))}>{remLabel}</SelectButton>
            </Line>
          )}
        </div>

        <div className="cmp-divider" />

        <div className="cmp-foot">
          <button type="button" className="cmp-more" onClick={() => setMore((v) => !v)}>
            {more ? "Fewer options" : "More options"}
          </button>
          <Button variant="primary" className="cmp-save" onClick={() => void onSave()} disabled={saving || !draft.calendarId} kbd="⌘↵">
            {saving ? "Saving…" : "Save"}
          </Button>
        </div>
      </div>

      {pop?.kind === "date" && <DatePicker anchor={pop.anchor} value={first} onPick={setDay} onClose={closePop} />}
      {pop?.kind === "lastDay" && <DatePicker anchor={pop.anchor} value={last} min={first} onPick={(d) => patch(withLastDay(draft, d))} onClose={closePop} />}
      {pop?.kind === "start" && <ScrollingMenu anchor={pop.anchor} entries={startEntries} width={140} onClose={closePop} />}
      {pop?.kind === "end" && <ScrollingMenu anchor={pop.anchor} entries={endEntries} width={210} onClose={closePop} />}
      {pop?.kind === "tz" && <ScrollingMenu anchor={pop.anchor} entries={tzEntries} width={250} onClose={closePop} />}
      {pop?.kind === "cal" && <Menu anchor={pop.anchor} entries={calEntries} width={Math.max(260, pop.anchor.w)} onClose={closePop} />}
      {pop?.kind === "delete" && eventId && (
        <Menu anchor={pop.anchor} width={220} onClose={closePop} entries={[
          { key: "h", section: "Delete this event?" },
          { key: "del", label: "Delete event", danger: true, icon: <Trash size={15} />, onSelect: () => void deleteEvent(eventId) },
          { key: "c", label: "Cancel" },
        ]} />
      )}
    </div>
  );
}

function Line({ icon, children, align = "center", className }: { icon?: ReactNode; children: ReactNode; align?: "center" | "start"; className?: string }) {
  return (
    <div className={cx("cmp-line", align === "start" && "cmp-line--start", className)}>
      <span className="cmp-line__icon">{icon}</span>
      <div className="cmp-line__body">{children}</div>
    </div>
  );
}

function AddRow({ icon, label, onClick }: { icon: ReactNode; label: string; onClick: () => void }) {
  return (
    <button type="button" className="cmp-add" onClick={onClick}>
      <span className="cmp-line__icon">{icon}</span>
      <span>{label}</span>
    </button>
  );
}

/** Menu that scrolls its selected item into view when opened (long time lists). */
function ScrollingMenu(props: { anchor: Anchor; entries: MenuEntry[]; width: number; onClose: () => void }) {
  useEffect(() => {
    const id = requestAnimationFrame(() => {
      const sel = document.querySelector(".ui-menu .ui-menu__item--selected");
      sel?.scrollIntoView({ block: "center" });
    });
    return () => cancelAnimationFrame(id);
  }, []);
  return <Menu {...props} />;
}
