// OWNER: shell agent. Main window: Sidebar + Toolbar + active view + Composer, global keyboard shortcuts.
import { Trash } from "@phosphor-icons/react";
import { useEffect, useRef, useState } from "react";
import { Menu, type Anchor } from "../../components/ui";
import { useApp } from "../../store/app";
import { Composer } from "../composer/Composer";
import { MonthView } from "../month/MonthView";
import { Sidebar } from "../sidebar/Sidebar";
import { DayView } from "../timegrid/DayView";
import { WeekView } from "../timegrid/WeekView";
import { Toolbar, SEARCH_INPUT_ID } from "../toolbar/Toolbar";
import { YearView } from "../year/YearView";
import "./AppShell.css";

const isTyping = (t: EventTarget | null) => {
  const el = t as HTMLElement | null;
  if (!el || !el.tagName) return false;
  return el.tagName === "INPUT" || el.tagName === "TEXTAREA" || el.tagName === "SELECT" || el.isContentEditable;
};

export function AppShell() {
  const view = useApp((s) => s.view);
  const collapsed = useApp((s) => s.sidebarCollapsed);
  const [confirm, setConfirm] = useState<{ eventId: string; anchor: Anchor } | null>(null);
  const confirmRef = useRef(confirm);
  confirmRef.current = confirm;

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const s = useApp.getState();
      if (e.defaultPrevented) return;
      const mod = e.metaKey || e.ctrlKey;
      const k = e.key.toLowerCase();
      const overlay = s.settingsOpen || s.connect.step !== "idle";

      // ⌘-shortcuts work even inside inputs (except plain editing keys)
      if (mod && !e.altKey) {
        if (k === ",") { e.preventDefault(); s.openSettings("general"); return; }
        if (overlay) return;
        if (k === "n" && !e.shiftKey) { e.preventDefault(); setConfirm(null); s.openComposer({}); return; }
        if (k === "f") {
          e.preventDefault();
          const input = document.getElementById(SEARCH_INPUT_ID) as HTMLInputElement | null;
          input?.focus();
          input?.select();
          return;
        }
        if (k === "r") { e.preventDefault(); void s.syncNow(null); return; }
        return;
      }
      if (overlay || isTyping(e.target) || e.altKey) return;

      if (e.key === "Escape") {
        if (confirmRef.current) return; // the menu closes itself
        if (s.composer) { s.closeComposer(); return; }
        if (s.selectedEventId) { s.selectEvent(null); return; }
        if (s.searchQuery) s.setSearchQuery("");
        return;
      }
      // The delete confirmation owns the keyboard while open: navigating away would orphan it.
      if (confirmRef.current) return;
      if (s.composer) return; // the composer owns the keyboard while open

      switch (e.key) {
        case "ArrowLeft": e.preventDefault(); s.goPrev(); return;
        case "ArrowRight": e.preventDefault(); s.goNext(); return;
        case "Backspace":
        case "Delete": {
          const id = s.selectedEventId;
          if (!id) return;
          e.preventDefault();
          const ev = s.events.find((x) => x.id === id);
          const cal = ev && s.calendars.find((c) => c.id === ev.calendarId);
          if (!ev) return;
          if (!cal || (cal.accessRole !== "owner" && cal.accessRole !== "writer")) {
            s.showToast("This event is on a read-only calendar.", "error");
            return;
          }
          const el = document.querySelector(`[data-event-id="${CSS.escape(id)}"]`);
          const r = el?.getBoundingClientRect();
          const anchor: Anchor = r ? { x: r.left, y: r.top, w: r.width, h: r.height } : { x: window.innerWidth / 2 - 110, y: window.innerHeight / 3, w: 0, h: 0 };
          setConfirm({ eventId: id, anchor });
          return;
        }
      }
      switch (k) {
        case "t": s.goToday(); return;
        case "d": s.setView("day"); return;
        case "w": s.setView("week"); return;
        case "m": s.setView("month"); return;
        case "y": s.setView("year"); return;
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  const confirmEvent = useApp((s) => (confirm ? s.events.find((e) => e.id === confirm.eventId) : undefined));
  // The event vanished (sync, navigation): drop the orphaned confirmation so its Enter handler unmounts.
  useEffect(() => {
    if (confirm && !confirmEvent) setConfirm(null);
  }, [confirm, confirmEvent]);

  return (
    <div className="sh">
      {!collapsed && <Sidebar />}
      <main className="sh__main">
        <Toolbar />
        <div className="sh__view">
          {view === "week" && <WeekView />}
          {view === "day" && <DayView />}
          {view === "month" && <MonthView />}
          {view === "year" && <YearView />}
        </div>
      </main>
      <Composer />
      {confirm && confirmEvent && (
        <Menu
          anchor={confirm.anchor}
          width={240}
          onClose={() => setConfirm(null)}
          entries={[
            { key: "q", section: <span>Delete “{confirmEvent.title || "(No title)"}”?</span> },
            {
              key: "del", label: confirmEvent.recurringEventId ? "Delete this occurrence" : "Delete event", danger: true, icon: <Trash size={15} />,
              hint: <span className="ui-kbd">↩</span>,
              onSelect: () => void useApp.getState().deleteEvent(confirmEvent.id),
            },
            { key: "cancel", label: "Cancel", hint: <span className="ui-kbd">esc</span> },
          ]}
        />
      )}
      {confirm && confirmEvent && (
        <ConfirmKeys onConfirm={() => { void useApp.getState().deleteEvent(confirmEvent.id); setConfirm(null); }} />
      )}
    </div>
  );
}

/** Enter confirms the delete menu (Escape is handled by the Menu's own dismiss). */
function ConfirmKeys({ onConfirm }: { onConfirm: () => void }) {
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Enter" && !e.isComposing && !isTyping(e.target)) { e.preventDefault(); e.stopPropagation(); onConfirm(); }
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [onConfirm]);
  return null;
}
