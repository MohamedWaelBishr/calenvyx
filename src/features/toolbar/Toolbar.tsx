// Main-window toolbar: Today / ‹ › / title / week chip · sync status · search · view switcher · account avatars.
// The whole bar is a window drag region (titleBarStyle Overlay).
import { ArrowsClockwise, CaretLeft, CaretRight, MagnifyingGlass, SidebarSimple, WarningCircle, X } from "@phosphor-icons/react";
import { addDays, format, getISOWeek } from "date-fns";
import { useEffect, useRef, useState, type ReactNode } from "react";
import { Avatar, Button, IconButton, Segmented, Spinner, TrafficLights, cx } from "../../components/ui";
import { fromDateKey, viewRange } from "../../lib/dates";
import type { Account, ViewMode } from "../../lib/types";
import { useApp } from "../../store/app";
import { avatarName } from "../sidebar/accountLabel";
import "./Toolbar.css";

const VIEWS: { value: ViewMode; label: string }[] = [
  { value: "day", label: "Day" },
  { value: "week", label: "Week" },
  { value: "month", label: "Month" },
  { value: "year", label: "Year" },
];

export const SEARCH_INPUT_ID = "tb-search";

export function Toolbar() {
  const view = useApp((s) => s.view);
  const cursor = useApp((s) => s.cursor);
  const weekStartsOn = useApp((s) => s.settings.weekStartsOn);
  const collapsed = useApp((s) => s.sidebarCollapsed);
  const loading = useApp((s) => s.loadingEvents);
  const { setView, goToday, goPrev, goNext, toggleSidebar } = useApp.getState();

  const d = fromDateKey(cursor);
  let title: ReactNode;
  if (view === "day") {
    title = (
      <>
        <span className="tb-title__long">{format(d, "EEEE, MMMM d")}</span>
        <span className="tb-title__short">{format(d, "EEE, MMM d")}</span>
        {" "}<span className="tb-title__muted">{format(d, "yyyy")}</span>
      </>
    );
  }
  else if (view === "year") title = format(d, "yyyy");
  else title = format(d, "MMMM yyyy");

  // ISO week of the visible week (use its Monday when weeks start on Sunday)
  const weekStart = viewRange("week", d, weekStartsOn).start;
  const isoWeek = getISOWeek(weekStartsOn === 0 ? addDays(weekStart, 1) : weekStart);
  const step = view;
  const showLoading = useDelayed(loading, 350);

  return (
    <header className={cx("tb", collapsed && "tb--collapsed")} data-tauri-drag-region>
      <div className="tb__group" data-tauri-drag-region>
        {collapsed && (
          <div className="tb__lead" data-tauri-drag-region>
            <TrafficLights />
            <IconButton title="Show sidebar" aria-label="Show sidebar" onClick={toggleSidebar}><SidebarSimple size={16} /></IconButton>
          </div>
        )}
        <Button variant="secondary" onClick={goToday} title="Go to today (T)">Today</Button>
        <div className="tb__nav">
          <IconButton title={`Previous ${step} (←)`} aria-label={`Previous ${step}`} onClick={goPrev}><CaretLeft size={16} /></IconButton>
          <IconButton title={`Next ${step} (→)`} aria-label={`Next ${step}`} onClick={goNext}><CaretRight size={16} /></IconButton>
        </div>
        <h1 className="tb-title" data-tauri-drag-region>{title}</h1>
        {view === "week" && <span className="tb-chip" data-tauri-drag-region>Week {isoWeek}</span>}
        {showLoading && <Spinner size={12} />}
      </div>
      <div className="tb__group tb__group--right" data-tauri-drag-region>
        <SyncStatus />
        <SearchField />
        <Segmented options={VIEWS} value={view} onChange={setView} />
        <AccountStack />
      </div>
    </header>
  );
}

/** `value` becomes true only after it stayed true for `ms` (avoids spinner flashes on fast loads). */
function useDelayed(value: boolean, ms: number): boolean {
  const [on, setOn] = useState(false);
  useEffect(() => {
    if (!value) { setOn(false); return; }
    const t = setTimeout(() => setOn(true), ms);
    return () => clearTimeout(t);
  }, [value, ms]);
  return on && value;
}

function relTime(iso: string | null, now: number): string {
  if (!iso) return "Not synced yet";
  const mins = Math.floor((now - new Date(iso).getTime()) / 60_000);
  if (mins < 1) return "Synced just now";
  if (mins < 60) return `Synced ${mins} min ago`;
  const h = Math.floor(mins / 60);
  if (h < 24) return `Synced ${h} h ago`;
  return `Synced ${format(new Date(iso), "MMM d")}`;
}

function SyncStatus() {
  const accounts = useApp((s) => s.accounts);
  const now = useApp((s) => s.now);
  const [busy, setBusy] = useState(false);
  const { syncNow, openSettings } = useApp.getState();
  const syncing = busy || accounts.some((a) => a.status === "syncing");
  const reauth = accounts.find((a) => a.status === "needs_reauth");
  const failed = accounts.find((a) => a.status === "error");
  // the stalest account decides "Synced N min ago"
  const stamps = accounts.map((a) => a.lastSyncedAt).filter((x): x is string => !!x).sort();
  const last = stamps.length === accounts.length ? stamps[0] ?? null : null;
  // tick with the store clock, but never show a future time
  const label = relTime(last, Math.max(now, Date.now()));

  const run = async () => {
    if (syncing) return;
    setBusy(true);
    try { await syncNow(null); } finally { setBusy(false); }
  };

  if (reauth && !syncing) {
    return (
      <button className="tb-sync tb-sync--warn" title={`${reauth.email} needs to sign in again`} onClick={() => openSettings("accounts", reauth.id)}>
        <WarningCircle size={14} weight="fill" /><span className="tb-sync__label">Reconnect needed</span>
      </button>
    );
  }
  return (
    <button className={cx("tb-sync", failed && !syncing && "tb-sync--warn")} onClick={run} disabled={syncing}
      title={failed && !syncing ? `Sync failed for ${failed.email}${failed.lastError ? `: ${failed.lastError}` : ""} — click to retry` : "Sync now (⌘R)"}>
      {syncing ? <Spinner size={13} /> : failed ? <WarningCircle size={14} weight="fill" /> : <ArrowsClockwise size={14} />}
      <span className="tb-sync__label">{syncing ? "Syncing…" : failed ? "Sync failed" : label}</span>
    </button>
  );
}

function SearchField() {
  const q = useApp((s) => s.searchQuery);
  const setQ = useApp((s) => s.setSearchQuery);
  const ref = useRef<HTMLInputElement>(null);
  const [focused, setFocused] = useState(false);
  return (
    <label className={cx("tb-search", focused && "tb-search--focus", q && "tb-search--filled")}>
      <MagnifyingGlass size={14} className="tb-search__icon" />
      <input
        ref={ref}
        id={SEARCH_INPUT_ID}
        type="text"
        spellCheck={false}
        autoComplete="off"
        placeholder="Search events"
        value={q}
        onChange={(e) => setQ(e.target.value)}
        onFocus={() => setFocused(true)}
        onBlur={() => setFocused(false)}
        onKeyDown={(e) => {
          if (e.key === "Escape") { e.stopPropagation(); setQ(""); ref.current?.blur(); }
        }}
      />
      {q ? (
        <button className="tb-search__clear" aria-label="Clear search" onMouseDown={(e) => e.preventDefault()} onClick={() => { setQ(""); ref.current?.focus(); }}>
          <X size={10} weight="bold" />
        </button>
      ) : !focused && <span className="tb-search__kbd">⌘F</span>}
    </label>
  );
}

function AccountStack() {
  const accounts = useApp((s) => s.accounts);
  const openSettings = useApp((s) => s.openSettings);
  const shown = accounts.slice(0, 4);
  const extra = accounts.length - shown.length;
  if (!accounts.length) return null;
  return (
    <button className="tb-avatars" title={accounts.map((a) => a.email).join("\n")} onClick={() => openSettings("accounts")} aria-label="Accounts">
      {shown.map((a: Account) => (
        <span key={a.id} className="tb-avatars__item">
          <Avatar name={avatarName(a)} color={a.color} src={a.pictureUrl} size={24} ring="var(--surface)" />
          {a.status === "needs_reauth" && <span className="tb-avatars__dot" />}
        </span>
      ))}
      {extra > 0 && <span className="tb-avatars__more">+{extra}</span>}
    </button>
  );
}
