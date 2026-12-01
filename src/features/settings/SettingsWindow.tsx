// OWNER: onboarding agent. Settings modal window (tabs; Accounts is the main one) — design 07.
import { Bell, CalendarBlank, GearSix, Palette, SlidersHorizontal, UserCircle, X } from "@phosphor-icons/react";
import { useEffect, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { useApp, type SettingsTab } from "../../store/app";
import { AccountsTab } from "./AccountsTab";
import { AppearanceTab } from "./AppearanceTab";
import { AdvancedTab, CalendarsTab, GeneralTab, NotificationsTab } from "./OtherTabs";
import "./settings.css";

const TABS: { key: SettingsTab; label: string; icon: ReactNode }[] = [
  { key: "general", label: "General", icon: <GearSix size={22} /> },
  { key: "appearance", label: "Appearance", icon: <Palette size={22} /> },
  { key: "accounts", label: "Accounts", icon: <UserCircle size={22} /> },
  { key: "calendars", label: "Calendars", icon: <CalendarBlank size={22} /> },
  { key: "notifications", label: "Notifications", icon: <Bell size={22} /> },
  { key: "advanced", label: "Advanced", icon: <SlidersHorizontal size={22} /> },
];

export function SettingsWindow() {
  const storeTab = useApp((s) => s.settingsTab);
  // QA helper (mock backend only, like devScenes): ?scene=settings&tab=general shows a specific tab
  // until the user picks one. (devScenes may call openSettings("accounts") more than once.)
  const [qaTab, setQaTab] = useState<SettingsTab | null>(() => {
    if (useApp.getState().backendKind !== "mock") return null;
    const t = new URLSearchParams(window.location.search).get("tab");
    return TABS.find((x) => x.key === t)?.key ?? null;
  });
  const tab = qaTab ?? storeTab;
  const close = useApp((s) => s.closeSettings);
  const hasAccounts = useApp((s) => s.accounts.length > 0);
  const winRef = useRef<HTMLDivElement>(null);

  // Esc closes — unless a menu/popover or the connect sheet is on top (they handle Esc themselves).
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      if (useApp.getState().connect.step !== "idle") return;
      if (document.querySelector(".ui-menu, .ui-popover")) return;
      close();
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [close]);

  // Last account removed → nothing to configure; fall back to the welcome screen.
  useEffect(() => { if (!hasAccounts) close(); }, [hasAccounts, close]);

  useEffect(() => { winRef.current?.focus(); }, []);

  const title = TABS.find((t) => t.key === tab)?.label ?? "Settings";

  return createPortal(
    <div className="st-scrim" onMouseDown={(e) => { if (e.target === e.currentTarget) close(); }}>
      <div ref={winRef} className="st-win" role="dialog" aria-modal="true" aria-label={`Settings — ${title}`} tabIndex={-1}>
        <header className="st-head">
          <div className="st-lights">
            <button type="button" className="st-light st-light--close" onClick={close} aria-label="Close settings" title="Close (Esc)">
              <X size={8} weight="bold" />
            </button>
            <span className="st-light st-light--off" />
            <span className="st-light st-light--off" />
          </div>
          <div className="st-head__title">{title}</div>
          <nav className="st-tabs" role="tablist" aria-label="Settings sections">
            {TABS.map((t) => (
              <button
                key={t.key} type="button" role="tab" aria-selected={t.key === tab}
                className={`st-tab${t.key === tab ? " st-tab--on" : ""}`}
                onClick={() => { setQaTab(null); useApp.setState({ settingsTab: t.key }); }}
              >
                {t.icon}
                <span>{t.label}</span>
              </button>
            ))}
          </nav>
        </header>
        <div className="st-body" role="tabpanel">
          {tab === "accounts" && <AccountsTab />}
          {tab === "general" && <GeneralTab />}
          {tab === "appearance" && <AppearanceTab />}
          {tab === "calendars" && <CalendarsTab />}
          {tab === "notifications" && <NotificationsTab />}
          {tab === "advanced" && <AdvancedTab />}
        </div>
      </div>
    </div>,
    document.body,
  );
}
