// Event details content shared by the Day-view inspector panel and the floating popover.
import {
  ArrowSquareOut, ArrowUpRight, Bell, CheckCircle, Clock, Copy, DotsThree, LinkSimple, Lock, MapPin,
  PencilSimple, Question, Repeat, TextAlignLeft, Trash, Users, VideoCamera, Warning, XCircle, Check,
} from "@phosphor-icons/react";
import { useMemo, useState, type ReactNode } from "react";
import { Badge, IconButton, Menu, Segmented, cx, rectToAnchor, type Anchor, type MenuEntry } from "../../components/ui";
import { eventBounds } from "../../lib/dates";
import type { Attendee, Calendar, CalendarEvent, ResponseStatus } from "../../lib/types";
import { eventColor, useApp } from "../../store/app";
import {
  fmtReminder, fmtShortRange, fmtWhen, guestSummary, initials, mapsUrl, personColor, rruleToText,
} from "./format";
import { RichDescription } from "./richText";

export const isReadOnly = (cal: Calendar | undefined) => !cal || cal.accessRole === "reader" || cal.accessRole === "freeBusyReader";

/** Other events (visible calendars) that overlap `ev` in time; other accounts first. */
export function findConflicts(ev: CalendarEvent, events: CalendarEvent[], calendars: Calendar[]): CalendarEvent[] {
  if (ev.allDay || ev.selfResponse === "declined") return [];
  const visible = new Set(calendars.filter((c) => c.visible).map((c) => c.id));
  const { start, end } = eventBounds(ev);
  return events
    .filter((o) => {
      if (o.id === ev.id || o.allDay || o.status === "cancelled" || o.selfResponse === "declined") return false;
      if (o.googleId === ev.googleId) return false; // same meeting seen through another account/calendar
      if (!visible.has(o.calendarId)) return false;
      const b = eventBounds(o);
      return b.start < end && b.end > start;
    })
    .sort((a, b) => Number(a.accountId === ev.accountId) - Number(b.accountId === ev.accountId) || a.start.localeCompare(b.start));
}

const STATUS_ICON: Record<ResponseStatus, { icon: ReactNode; label: string }> = {
  accepted: { icon: <CheckCircle size={17} weight="fill" color="var(--success)" />, label: "Going" },
  tentative: { icon: <Question size={17} weight="fill" color="var(--warning)" />, label: "Maybe" },
  declined: { icon: <XCircle size={17} weight="fill" color="var(--danger)" />, label: "Not going" },
  needsAction: { icon: <Clock size={17} color="var(--text-muted)" />, label: "Awaiting response" },
};

function Row({ icon, children, align = "center", className }: { icon: ReactNode; children: ReactNode; align?: "center" | "start"; className?: string }) {
  return (
    <div className={cx("insp-row", align === "start" && "insp-row--start", className)}>
      <span className="insp-row__icon">{icon}</span>
      <div className="insp-row__body">{children}</div>
    </div>
  );
}

function GuestRow({ a }: { a: Attendee }) {
  const label = a.name || a.email;
  const st = STATUS_ICON[a.responseStatus];
  return (
    <div className="insp-guest" title={`${a.email} · ${st.label}`}>
      <span className="insp-guest__avatar" style={{ background: personColor(a.email) }}>{initials(a)}</span>
      <span className="insp-guest__name">{label}{a.self && <span className="insp-guest__you"> (you)</span>}</span>
      {a.organizer && <Badge>Organizer</Badge>}
      {a.optional && !a.organizer && <span className="insp-guest__opt">Optional</span>}
      <span className="insp-guest__status" aria-label={st.label}>{st.icon}</span>
    </div>
  );
}

export function EventDetails({ event, variant, onDone, editAnchor }: {
  event: CalendarEvent;
  variant: "panel" | "popover";
  /** Called after an action that should close the popover (edit, delete, duplicate). */
  onDone?: () => void;
  /** Anchor used when opening the editor. */
  editAnchor?: () => Anchor | null;
}) {
  const calendars = useApp((s) => s.calendars);
  const accounts = useApp((s) => s.accounts);
  const events = useApp((s) => s.events);
  const openEditor = useApp((s) => s.openEditor);
  const openComposer = useApp((s) => s.openComposer);
  const deleteEvent = useApp((s) => s.deleteEvent);
  const respond = useApp((s) => s.respond);
  const openUrl = useApp((s) => s.openUrl);
  const showToast = useApp((s) => s.showToast);

  const cal = calendars.find((c) => c.id === event.calendarId);
  const account = accounts.find((a) => a.id === event.accountId);
  const readOnly = isReadOnly(cal);
  const compact = variant === "popover";

  const [menu, setMenu] = useState<null | { kind: "delete" | "more"; anchor: Anchor }>(null);
  const [showAllGuests, setShowAllGuests] = useState(false);
  const [pendingRsvp, setPendingRsvp] = useState<ResponseStatus | null>(null);

  const conflicts = useMemo(() => findConflicts(event, events, calendars), [event, events, calendars]);
  const { start } = eventBounds(event);
  const repeat = rruleToText(event.recurrence, start) ?? (event.recurringEventId ? "Repeating event" : null);

  const guests = useMemo(() => {
    const rank = (a: Attendee) => (a.organizer ? 0 : a.self ? 1 : 2);
    return [...event.attendees].sort((a, b) => rank(a) - rank(b));
  }, [event.attendees]);
  const guestLimit = compact ? 4 : 5;
  const visibleGuests = showAllGuests ? guests : guests.slice(0, guestLimit);
  const hiddenGuests = guests.length - visibleGuests.length;

  const selfAtt = event.attendees.find((a) => a.self);
  const canRsvp = !readOnly && (selfAtt ? !selfAtt.organizer : false);
  const rsvpValue = (pendingRsvp ?? event.selfResponse ?? "needsAction") as ResponseStatus;

  const color = cal?.color ?? eventColor(event, cal);

  const onEdit = () => {
    openEditor(event.id, editAnchor?.() ?? null);
    onDone?.();
  };
  const onDuplicate = () => {
    openComposer({
      calendarId: readOnly ? undefined : event.calendarId,
      title: event.title, description: event.description, location: event.location,
      start: event.start, end: event.end, allDay: event.allDay, timeZone: event.timeZone ?? undefined,
      recurrence: event.recurrence, attendees: event.attendees.filter((a) => !a.self).map((a) => a.email),
      addMeet: !!event.meetUrl, // [] = "no reminders" stays as-is; null would mean calendar defaults.
      reminderMinutes: [...event.reminderMinutes],
    }, editAnchor?.() ?? null);
    onDone?.();
  };
  const onRsvp = async (r: ResponseStatus) => {
    if (r === event.selfResponse) return;
    setPendingRsvp(r);
    try { await respond(event.id, r); } finally { setPendingRsvp(null); }
  };
  const copyMeet = async () => {
    if (!event.meetUrl) return;
    try {
      await navigator.clipboard.writeText(event.meetUrl);
      showToast("Meet link copied");
    } catch {
      showToast("Couldn't copy the link", "error");
    }
  };

  const deleteEntries: MenuEntry[] = [
    { key: "h", section: event.recurringEventId ? "Delete this occurrence?" : `Delete “${event.title || "(No title)"}”?` },
    { key: "del", label: event.recurringEventId ? "Delete this event only" : "Delete event", danger: true, icon: <Trash size={15} />, onSelect: () => { onDone?.(); void deleteEvent(event.id); } },
    { key: "cancel", label: "Cancel" },
  ];
  const moreEntries: MenuEntry[] = [
    ...(event.htmlLink ? [{ key: "gc", label: "Open in Google Calendar", icon: <ArrowSquareOut size={15} />, onSelect: () => void openUrl(event.htmlLink!) }] : []),
    ...(event.meetUrl ? [{ key: "meet", label: "Copy Meet link", icon: <LinkSimple size={15} />, onSelect: () => void copyMeet() }] : []),
    { key: "dup", label: "Duplicate", icon: <Copy size={15} />, onSelect: onDuplicate },
  ];

  const meetLabel = event.meetUrl?.replace(/^https?:\/\//, "");

  return (
    <div className={cx("insp", compact ? "insp--popover" : "insp--panel")}>
      <div className="insp__scroll">
        <div className="insp__head">
          <div className="insp-chip" title={`${cal?.name ?? "Calendar"} · ${account?.email ?? ""}`}>
            <span className="insp-chip__dot" style={{ background: color }} />
            <span className="insp-chip__name">{cal?.name ?? "Calendar"}</span>
            {account && <span className="insp-chip__acct">· {account.email}</span>}
            {readOnly && <Lock size={11} className="insp-chip__lock" aria-label="Read-only calendar" />}
          </div>
          <div className="insp__actions">
            {!readOnly && (
              <>
                <IconButton title="Edit event" aria-label="Edit event" onClick={onEdit}><PencilSimple size={16} /></IconButton>
                <IconButton title="Delete event" aria-label="Delete event" active={menu?.kind === "delete"}
                  onClick={(e) => setMenu({ kind: "delete", anchor: rectToAnchor(e.currentTarget.getBoundingClientRect()) })}>
                  <Trash size={16} />
                </IconButton>
              </>
            )}
            <IconButton title="More actions" aria-label="More actions" active={menu?.kind === "more"}
              onClick={(e) => setMenu({ kind: "more", anchor: rectToAnchor(e.currentTarget.getBoundingClientRect()) })}>
              <DotsThree size={18} weight="bold" />
            </IconButton>
          </div>
        </div>

        <h2 className={cx("insp__title", event.selfResponse === "declined" && "insp__title--declined")}>{event.title || "(No title)"}</h2>

        {conflicts.length > 0 && (
          <div className="insp-conflict" role="note">
            <Warning size={16} weight="bold" className="insp-conflict__icon" />
            <div className="insp-conflict__body">
              <div className="insp-conflict__title">
                Overlaps with {conflicts[0].title || "(No title)"}
                {conflicts.length > 1 && <span className="insp-conflict__more"> and {conflicts.length - 1} more</span>}
              </div>
              {conflicts.slice(0, 3).map((o) => {
                const oc = calendars.find((c) => c.id === o.calendarId);
                const oa = accounts.find((a) => a.id === o.accountId);
                return (
                  <div key={o.id} className="insp-conflict__line">
                    {conflicts.length > 1 && <>{o.title || "(No title)"} · </>}
                    {oc?.name ?? "Calendar"}{oa ? ` · ${oa.email}` : ""} · {fmtShortRange(o)}
                  </div>
                );
              })}
            </div>
          </div>
        )}

        <div className="insp__rows">
          <Row icon={<Clock size={18} />}><span className="insp-text">{fmtWhen(event)}</span></Row>
          {repeat && <Row icon={<Repeat size={18} />}><span className="insp-text">{repeat}</span></Row>}
          {event.meetUrl && (
            <Row icon={<VideoCamera size={18} />} align="start" className="insp-row--meet">
              <button className="insp-meet" onClick={() => void openUrl(event.meetUrl!)}>
                Join Google Meet <ArrowUpRight size={13} weight="bold" />
              </button>
              <span className="insp-muted insp-ellipsis" title={event.meetUrl}>{meetLabel}</span>
            </Row>
          )}
          {event.location && (
            <Row icon={<MapPin size={18} />}>
              <button className="insp-loc" title="Open in Maps" onClick={() => void openUrl(mapsUrl(event.location!))}>{event.location}</button>
            </Row>
          )}
          {event.reminderMinutes.length > 0 && (
            <Row icon={<Bell size={18} />}>
              <span className="insp-text">{[...event.reminderMinutes].sort((a, b) => a - b).map(fmtReminder).join(", ")}</span>
            </Row>
          )}
        </div>

        {guests.length > 0 && (
          <>
            <div className="insp__sep" />
            <Row icon={<Users size={18} />} align="start">
              <div className="insp-guests__head">
                <span className="insp-text insp-text--strong">{guests.length} guest{guests.length === 1 ? "" : "s"}</span>
                <span className="insp-muted">{guestSummary(guests)}</span>
              </div>
              <div className="insp-guests">
                {visibleGuests.map((a) => <GuestRow key={a.email} a={a} />)}
                {(hiddenGuests > 0 || showAllGuests) && guests.length > guestLimit && (
                  <button className="insp-textbtn" onClick={() => setShowAllGuests((v) => !v)}>
                    {showAllGuests ? "Show fewer" : `Show ${hiddenGuests} more guest${hiddenGuests === 1 ? "" : "s"}`}
                  </button>
                )}
              </div>
            </Row>
          </>
        )}

        {event.description && event.description.trim() && (
          <>
            <div className="insp__sep" />
            <Row icon={<TextAlignLeft size={18} />} align="start">
              <RichDescription className="insp-desc" text={event.description} onOpen={(u) => void openUrl(u)} />
            </Row>
          </>
        )}
      </div>

      {canRsvp && (
        <div className="insp-rsvp">
          <div className="insp-rsvp__label">
            <span className="insp-rsvp__q">Going?</span>
            {account && <span className="insp-muted insp-ellipsis">as {account.email}</span>}
          </div>
          <Segmented<ResponseStatus>
            accent
            value={rsvpValue}
            onChange={(v) => void onRsvp(v)}
            options={[
              { value: "accepted", label: <span className="insp-rsvp__opt">{rsvpValue === "accepted" && <Check size={12} weight="bold" />}Yes</span> },
              { value: "tentative", label: "Maybe" },
              { value: "declined", label: "No" },
            ]}
          />
        </div>
      )}

      {menu && (
        <Menu
          anchor={menu.anchor}
          width={menu.kind === "delete" ? 230 : 220}
          entries={menu.kind === "delete" ? deleteEntries : moreEntries}
          onClose={() => setMenu(null)}
        />
      )}
    </div>
  );
}
