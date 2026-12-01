// OWNER: onboarding agent. Settings → General / Calendars / Notifications / Advanced.
import { BellSimpleSlash, Database, Info, Key } from "@phosphor-icons/react";
import { useState } from "react";
import { Segmented, SelectButton, Spinner, Toggle } from "../../components/ui";
import { isTauri } from "../../lib/api";
import { defaultWritableCalendar, useApp } from "../../store/app";
import {
  AccountHeading, AccountStatusLine, CalendarTable, Row, SYNC_OPTIONS, defaultCalendarEntries, syncLabel,
} from "./shared";

export function GeneralTab() {
  const settings = useApp((s) => s.settings);
  const accounts = useApp((s) => s.accounts);
  const calendars = useApp((s) => s.calendars);
  const updateSettings = useApp((s) => s.updateSettings);
  const current = defaultWritableCalendar(calendars, settings);
  const currentAccount = accounts.find((a) => a.id === current?.accountId);

  return (
    <div className="st-page">
      <div className="st-form">
        <Row label="Week starts on">
          <Segmented<"0" | "1">
            options={[{ value: "0", label: "Sunday" }, { value: "1", label: "Monday" }]}
            value={String(settings.weekStartsOn) as "0" | "1"} onChange={(v) => void updateSettings({ weekStartsOn: v === "1" ? 1 : 0 })}
          />
        </Row>
        <Row label="Default calendar for new events" hint="Used by “New event” unless you pick another calendar.">
          <SelectButton className="st-select st-select--wide" width={300}
            entries={defaultCalendarEntries(accounts, calendars, current?.id ?? null, (id) => void updateSettings({ defaultCalendarId: id }))}>
            {current ? (
              <span className="st-opt"><i style={{ background: current.color }} />{current.name}<em>{currentAccount?.email}</em></span>
            ) : <span className="st-opt st-opt--muted">No writable calendar</span>}
          </SelectButton>
        </Row>
      </div>
    </div>
  );
}

export function CalendarsTab() {
  const accounts = useApp((s) => s.accounts);
  const calendars = useApp((s) => s.calendars);
  const shown = calendars.filter((c) => c.visible).length;
  return (
    <div className="st-page st-page--wide">
      <p className="st-lead">{shown} of {calendars.length} calendars shown across {accounts.length} account{accounts.length === 1 ? "" : "s"}. Colors and visibility only change Calenvyx, not Google.</p>
      {accounts.map((a) => (
        <section key={a.id} className="st-sec">
          <AccountHeading account={a} right={<AccountStatusLine account={a} />} />
          <CalendarTable calendars={calendars.filter((c) => c.accountId === a.id)} />
        </section>
      ))}
    </div>
  );
}

export function NotificationsTab() {
  const accounts = useApp((s) => s.accounts);
  const calendars = useApp((s) => s.calendars);
  const updateCalendar = useApp((s) => s.updateCalendar);
  const demo = useApp((s) => s.backendKind === "mock");
  const on = calendars.filter((c) => c.notify).length;
  return (
    <div className="st-page">
      <div className="st-summary">
        <span className="st-summary__num">{on}<small>/{calendars.length}</small></span>
        <div>
          <b>{on === 0 ? "Notifications are off for every calendar" : `Notifications are on for ${on} calendar${on === 1 ? "" : "s"}`}</b>
          <span>
            Calenvyx shows a macOS notification for each event reminder (from Google’s reminder settings, for example
            “10 minutes before”) in calendars with notifications on. Change an event’s reminders when editing it.
            {demo && " Demo calendars don’t send notifications."}
          </span>
        </div>
      </div>
      {accounts.map((a) => {
        const cals = calendars.filter((c) => c.accountId === a.id);
        if (!cals.length) return null;
        return (
          <section key={a.id} className="st-sec">
            <AccountHeading account={a} />
            <div className="st-box">
              {cals.map((c) => (
                <div key={c.id} className="st-nrow">
                  <span className="st-nrow__dot" style={{ background: c.color }} />
                  <span className="st-nrow__name">{c.name}{!c.visible && <em>hidden</em>}</span>
                  {!c.notify && <BellSimpleSlash size={13} className="st-nrow__muted" />}
                  <Toggle on={c.notify} onChange={(v) => void updateCalendar(c.id, { notify: v })} label={`Notifications for ${c.name}`} />
                </div>
              ))}
            </div>
          </section>
        );
      })}
    </div>
  );
}

export function AdvancedTab() {
  const settings = useApp((s) => s.settings);
  const status = useApp((s) => s.status);
  const demo = useApp((s) => s.backendKind === "mock");
  const updateSettings = useApp((s) => s.updateSettings);
  const enableDemo = useApp((s) => s.enableDemo);
  const disableDemo = useApp((s) => s.disableDemo);
  const [switching, setSwitching] = useState(false);
  const canLeaveDemo = isTauri();

  return (
    <div className="st-page">
      <div className="st-form">
        <Row label="Sync" hint="How often Calenvyx checks Google for changes. Edits you make are sent right away.">
          <SelectButton className="st-select" width={180}
            entries={SYNC_OPTIONS.map((o) => ({ key: String(o.value), label: o.label, selected: o.value === settings.syncIntervalMinutes, onSelect: () => void updateSettings({ syncIntervalMinutes: o.value }) }))}>
            {syncLabel(settings.syncIntervalMinutes)}
          </SelectButton>
        </Row>
        <Row
          label="Demo mode"
          hint={canLeaveDemo
            ? "Shows sample accounts and events kept in memory. Nothing is sent to Google."
            : "Always on in a browser preview — Google sign-in needs the Calenvyx app."}
        >
          <span className="st-inline">
            {switching && <Spinner size={13} />}
            <span className={canLeaveDemo ? undefined : "st-disabled"} aria-disabled={!canLeaveDemo}>
              <Toggle on={demo} label="Demo mode" onChange={async (v) => {
                setSwitching(true);
                try { await (v ? enableDemo() : disableDemo()); } finally { setSwitching(false); }
              }} />
            </span>
          </span>
        </Row>
        <Row label="Version">
          <span className="st-mono">{status?.version ?? "—"}{demo ? " · demo data" : ""}</span>
        </Row>
      </div>
      <div className="st-facts">
        <div><Database size={15} /><span>Calendars and events are cached locally on this Mac.</span></div>
        <div><Key size={15} /><span>Sign-in tokens live in the macOS Keychain — never in plain files.</span></div>
        <div><Info size={15} /><span>Calenvyx talks to Google directly. There are no Calenvyx servers.</span></div>
      </div>
    </div>
  );
}
