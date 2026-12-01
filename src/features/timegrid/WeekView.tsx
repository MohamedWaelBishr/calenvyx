// Week view: 7-column time grid; clicking an event opens the EventPopover anchored to its block.
import { addDays } from "date-fns";
import { useCallback, useMemo, useState } from "react";
import type { Anchor } from "../../components/ui";
import { fromDateKey, viewRange } from "../../lib/dates";
import type { CalendarEvent } from "../../lib/types";
import { useApp } from "../../store/app";
import { EventPopover } from "../inspector";
import { TimeGrid } from "./TimeGrid";

export function WeekView() {
  const cursor = useApp((s) => s.cursor);
  const weekStartsOn = useApp((s) => s.settings.weekStartsOn);
  const selectedEventId = useApp((s) => s.selectedEventId);
  const selectEvent = useApp((s) => s.selectEvent);
  const openEditor = useApp((s) => s.openEditor);
  const [popover, setPopover] = useState<{ eventId: string; anchor: Anchor } | null>(null);

  const days = useMemo(() => {
    const { start } = viewRange("week", fromDateKey(cursor), weekStartsOn);
    return Array.from({ length: 7 }, (_, i) => addDays(start, i));
  }, [cursor, weekStartsOn]);

  // the popover lives only while its event stays selected (Esc / delete / navigation clear it)
  const open = popover && popover.eventId === selectedEventId ? popover : null;

  const activate = useCallback((ev: CalendarEvent, anchor: Anchor) => {
    selectEvent(ev.id);
    setPopover({ eventId: ev.id, anchor });
  }, [selectEvent]);

  const close = useCallback(() => {
    setPopover(null);
    selectEvent(null);
  }, [selectEvent]);

  return (
    <>
      <TimeGrid
        variant="week"
        days={days}
        activeEventId={open?.eventId ?? null}
        onEventActivate={activate}
        onEventOpen={(ev, anchor) => { setPopover(null); openEditor(ev.id, anchor); }}
        onBackgroundPointerDown={() => {
          if (!open) return false;
          close();
          return true;
        }}
      />
      {open && <EventPopover eventId={open.eventId} anchor={open.anchor} onClose={close} />}
    </>
  );
}
