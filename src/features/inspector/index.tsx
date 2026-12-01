// OWNER: events agent. Event details: Day-view inspector panel + floating popover (Week/Month/Year).
import { CalendarBlank } from "@phosphor-icons/react";
import { useCallback, useEffect, useMemo, useRef } from "react";
import { Floating, rectToAnchor, type Anchor } from "../../components/ui";
import { useApp } from "../../store/app";
import { EventDetails } from "./EventDetails";
import { guardDismiss, nestedOverlayOpen } from "./overlayGuard";
import "./inspector.css";

/** Right-hand details panel (Day view). eventId null → empty state. Fills its container. */
export function EventInspector({ eventId }: { eventId: string | null }) {
  const event = useApp((s) => (eventId ? s.events.find((e) => e.id === eventId) : undefined));
  const ref = useRef<HTMLDivElement>(null);
  const anchor = useCallback(() => (ref.current ? rectToAnchor(ref.current.getBoundingClientRect()) : null), []);
  return (
    <div ref={ref} className="insp-host">
      {event ? (
        <EventDetails key={event.id} event={event} variant="panel" editAnchor={anchor} />
      ) : (
        <div className="insp-empty">
          <CalendarBlank size={30} className="insp-empty__icon" />
          <span>Select an event to see details</span>
        </div>
      )}
    </div>
  );
}

/** Floating details card anchored to an event block (Week/Month/Year views). */
export function EventPopover({ eventId, anchor, onClose }: { eventId: string; anchor: Anchor; onClose: () => void }) {
  const event = useApp((s) => s.events.find((e) => e.id === eventId));
  const dismiss = useMemo(() => guardDismiss(onClose), [onClose]);
  const editAnchor = useCallback(() => anchor, [anchor]);
  // Escape: close only this popover (or its nested menu) — mark it handled so global shortcuts don't also run.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || e.defaultPrevented) return;
      e.preventDefault();
      if (!nestedOverlayOpen()) onClose();
    };
    document.addEventListener("keydown", onKey, true);
    return () => document.removeEventListener("keydown", onKey, true);
  }, [onClose]);
  if (!event) return null;
  return (
    <Floating anchor={anchor} placement="right" gap={8} className="ui-popover insp-popover" onClose={dismiss}>
      <EventDetails key={event.id} event={event} variant="popover" onDone={onClose} editAnchor={editAnchor} />
    </Floating>
  );
}
