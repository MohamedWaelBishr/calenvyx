// OWNER: onboarding agent. Pieces shared by the settings tabs.
import { CaretDown, Check } from "@phosphor-icons/react";
import { differenceInCalendarDays, format, parseISO } from "date-fns";
import { useRef, useState, type ReactNode } from "react";
import { Avatar, ColorCheckbox, Floating, Spinner, Toggle, rectToAnchor, type Anchor, type MenuEntry } from "../../components/ui";
import { CALENDAR_SWATCHES } from "../../lib/colors";
import type { Account, Calendar } from "../../lib/types";
import { useApp } from "../../store/app";
import { RoleBadge } from "../connect/ConnectFlow";

export function reconnectAccount(accountId: string) {
  void useApp.getState().startConnect(accountId);
}

/** Avatar initial source: the email domain ("northwind" → N, "gmail" → G), like the sidebar/toolbar. */
export const avatarName = (a: Account) => a.email.split("@")[1]?.split(".")[0] || a.name || a.email;

export function relativeSynced(iso: string | null, now: number): string {
  if (!iso) return "Not synced yet";
  const t = parseISO(iso).getTime();
  const mins = Math.floor((now - t) / 60_000);
  if (mins < 1) return "Synced just now";
  if (mins < 60) return `Synced ${mins} min ago`;
  const hrs = Math.floor(mins / 60);
  if (hrs < 24) return `Synced ${hrs} h ago`;
  const days = differenceInCalendarDays(now, t);
  return days === 1 ? "Synced yesterday" : `Synced ${format(t, "MMM d")}`;
}

export const accountKind = (a: Account) => (a.hostedDomain && !/gmail\.com$/i.test(a.hostedDomain) ? "Google Workspace" : "Personal Google account");
export const connectedOn = (a: Account) => {
  const d = parseISO(a.connectedAt);
  return Number.isNaN(d.getTime()) ? "" : `Connected ${format(d, "MMM d, yyyy")}`;
};

/** Dot + text line under an account (Synced N min ago / Syncing… / Sign-in expired / Sync error). */
export function AccountStatusLine({ account }: { account: Account }) {
  const now = useApp((s) => s.now);
  switch (account.status) {
    case "syncing":
      return <span className="st-status st-status--syncing"><Spinner size={9} />Syncing…</span>;
    case "needs_reauth":
      return <span className="st-status st-status--warn"><i />Sign-in expired</span>;
    case "error":
      return <span className="st-status st-status--error" title={account.lastError ?? undefined}><i />Sync error</span>;
    default:
      return <span className="st-status st-status--ok"><i />{relativeSynced(account.lastSyncedAt, now)}</span>;
  }
}

export function StatusBadge({ account }: { account: Account }) {
  const map = {
    active: ["ok", "Active"], syncing: ["sync", "Syncing…"], needs_reauth: ["warn", "Sign-in expired"], error: ["error", "Sync error"],
  } as const;
  const [cls, label] = map[account.status];
  return <span className={`st-badge st-badge--${cls}`}>{account.status === "syncing" ? <Spinner size={9} /> : <i />}{label}</span>;
}

/** Color swatch button → swatch grid popover. */
export function SwatchButton({ calendar }: { calendar: Calendar }) {
  const ref = useRef<HTMLButtonElement>(null);
  const [anchor, setAnchor] = useState<Anchor | null>(null);
  const updateCalendar = useApp((s) => s.updateCalendar);
  return (
    <>
      <button
        ref={ref} type="button" className="st-swatch-btn" aria-label={`Color of ${calendar.name}`} aria-haspopup="menu"
        onClick={() => setAnchor(anchor ? null : rectToAnchor(ref.current!.getBoundingClientRect()))}
      >
        <span style={{ background: calendar.color }} />
        <CaretDown size={10} />
      </button>
      {anchor && (
        <Floating anchor={anchor} className="ui-menu st-swatches" onClose={() => setAnchor(null)} ignoreRef={ref}>
          <div className="st-swatches__grid" role="menu">
            {CALENDAR_SWATCHES.map((c) => {
              const on = c.toLowerCase() === calendar.color.toLowerCase();
              return (
                <button key={c} type="button" role="menuitemradio" aria-checked={on} aria-label={c} className={`st-swatch${on ? " st-swatch--on" : ""}`}
                  style={{ background: c }} onClick={() => { setAnchor(null); if (!on) void updateCalendar(calendar.id, { color: c }); }}>
                  {on && <Check size={12} weight="bold" />}
                </button>
              );
            })}
          </div>
        </Floating>
      )}
    </>
  );
}

/** Table of calendars with Show / color / name / role / Notify columns. */
export function CalendarTable({ calendars, showNotify = true }: { calendars: Calendar[]; showNotify?: boolean }) {
  const updateCalendar = useApp((s) => s.updateCalendar);
  return (
    <div className="st-table" role="table">
      <div className="st-table__head" role="row">
        <span className="st-col-show">Show</span>
        <span className="st-col-name">Calendar</span>
        <span className="st-col-role">Your role</span>
        {showNotify && <span className="st-col-notify">Notify</span>}
      </div>
      {calendars.map((c) => (
        <div key={c.id} className={`st-table__row${c.visible ? "" : " st-table__row--off"}`} role="row">
          <span className="st-col-show">
            <ColorCheckbox checked={c.visible} color={c.color} onChange={(v) => void updateCalendar(c.id, { visible: v })} title={c.visible ? "Hide calendar" : "Show calendar"} />
            <SwatchButton calendar={c} />
          </span>
          <span className="st-col-name" title={c.description ?? c.name}>{c.name}{c.primary && <em>Primary</em>}</span>
          <span className="st-col-role"><RoleBadge role={c.accessRole} tone="color" /></span>
          {showNotify && (
            <span className="st-col-notify"><Toggle on={c.notify} onChange={(v) => void updateCalendar(c.id, { notify: v })} label={`Notifications for ${c.name}`} /></span>
          )}
        </div>
      ))}
      {calendars.length === 0 && <div className="st-table__empty">No calendars from this account.</div>}
    </div>
  );
}

export function AccountHeading({ account, right }: { account: Account; right?: ReactNode }) {
  return (
    <div className="st-acct-heading">
      <Avatar name={avatarName(account)} color={account.color} src={account.pictureUrl} size={20} />
      <span>{account.email}</span>
      {right}
    </div>
  );
}

/** Grouped menu entries: writable calendars per account. */
export function defaultCalendarEntries(accounts: Account[], calendars: Calendar[], selectedId: string | null, onPick: (id: string) => void): MenuEntry[] {
  const out: MenuEntry[] = [];
  for (const a of accounts) {
    const cals = calendars.filter((c) => c.accountId === a.id && (c.accessRole === "owner" || c.accessRole === "writer"));
    if (!cals.length) continue;
    out.push({ key: `s-${a.id}`, section: <><Avatar name={avatarName(a)} color={a.color} src={a.pictureUrl} size={14} />{a.email}</> });
    for (const c of cals) {
      out.push({
        key: c.id,
        label: <span className="st-opt"><i style={{ background: c.color }} />{c.name}</span>,
        selected: c.id === selectedId,
        onSelect: () => onPick(c.id),
      });
    }
  }
  return out;
}

export function Row({ label, hint, children }: { label: ReactNode; hint?: ReactNode; children: ReactNode }) {
  return (
    <div className="st-row">
      <div className="st-row__label">
        <span>{label}</span>
        {hint && <small>{hint}</small>}
      </div>
      <div className="st-row__control">{children}</div>
    </div>
  );
}

export const SYNC_OPTIONS = [
  { value: 1, label: "Every minute" },
  { value: 5, label: "Every 5 minutes" },
  { value: 15, label: "Every 15 minutes" },
  { value: 30, label: "Every 30 minutes" },
];
export const syncLabel = (m: number) => SYNC_OPTIONS.find((o) => o.value === m)?.label ?? `Every ${m} minutes`;
