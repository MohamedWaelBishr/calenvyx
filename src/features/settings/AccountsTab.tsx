// OWNER: onboarding agent. Settings → Accounts (design 07-settings-accounts).
import { ArrowsClockwise, Check, ShieldCheck, SignOut, Warning } from "@phosphor-icons/react";
import { useState } from "react";
import { Avatar, Button, SectionLabel, SelectButton, Spinner, Toggle } from "../../components/ui";
import type { Account } from "../../lib/types";
import { useApp } from "../../store/app";
import { GoogleG } from "../welcome/brand";
import {
  AccountStatusLine, CalendarTable, avatarName, StatusBadge, SYNC_OPTIONS, accountKind, connectedOn, reconnectAccount, syncLabel,
} from "./shared";

export function AccountsTab() {
  const accounts = useApp((s) => s.accounts);
  const selectedId = useApp((s) => s.settingsAccountId);
  const connecting = useApp((s) => s.connect.step !== "idle");
  const startConnect = useApp((s) => s.startConnect);
  const selected = accounts.find((a) => a.id === selectedId) ?? accounts[0] ?? null;

  return (
    <div className="st-accounts">
      <div className="st-alist">
        <div className="st-alist__top">
          <SectionLabel style={{ padding: "0 6px" }}>Google accounts</SectionLabel>
          <div className="st-alist__rows" role="listbox" aria-label="Google accounts">
            {accounts.map((a) => (
              <div
                key={a.id} role="option" aria-selected={a.id === selected?.id} tabIndex={0}
                className={`st-arow${a.id === selected?.id ? " st-arow--on" : ""}`}
                onClick={() => useApp.setState({ settingsAccountId: a.id })}
                onKeyDown={(e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); useApp.setState({ settingsAccountId: a.id }); } }}
              >
                <Avatar name={avatarName(a)} color={a.color} src={a.pictureUrl} size={32} />
                <div className="st-arow__text">
                  <span className="st-arow__email" title={a.email}>{a.email}</span>
                  <AccountStatusLine account={a} />
                </div>
                {a.status === "needs_reauth" && (
                  <button type="button" className="st-reconnect" disabled={connecting}
                    onClick={(e) => { e.stopPropagation(); useApp.setState({ settingsAccountId: a.id }); reconnectAccount(a.id); }}>
                    Reconnect
                  </button>
                )}
              </div>
            ))}
          </div>
        </div>
        <div className="st-alist__bottom">
          <p>Sign-in happens in your browser.</p>
          <button type="button" className="st-add" disabled={connecting} onClick={() => void startConnect()}>
            {connecting ? <Spinner size={13} /> : <GoogleG size={14} />}
            Add Google account
          </button>
        </div>
      </div>
      <div className="st-detail">
        {selected ? <AccountDetail key={selected.id} account={selected} /> : <div className="st-empty">No Google accounts connected.</div>}
      </div>
    </div>
  );
}

function accessRows(scopes: string[]): { title: string; scope: string }[] {
  const has = (...s: string[]) => scopes.some((x) => s.includes(x));
  const rows: { title: string; scope: string }[] = [];
  if (has("https://www.googleapis.com/auth/calendar")) rows.push({ title: "Calendars", scope: "read & write" });
  else if (has("https://www.googleapis.com/auth/calendar.events")) rows.push({ title: "Events", scope: "read & write" });
  else if (has("https://www.googleapis.com/auth/calendar.readonly")) rows.push({ title: "Calendars", scope: "read only" });
  const email = has("email", "https://www.googleapis.com/auth/userinfo.email");
  const profile = has("profile", "https://www.googleapis.com/auth/userinfo.profile");
  if (email && profile) rows.push({ title: "Email address & profile", scope: "read" });
  else if (email) rows.push({ title: "Email address", scope: "read" });
  else if (profile) rows.push({ title: "Profile", scope: "name & picture" });
  return rows;
}

function AccountDetail({ account }: { account: Account }) {
  const calendars = useApp((s) => s.calendars);
  const settings = useApp((s) => s.settings);
  const updateSettings = useApp((s) => s.updateSettings);
  const syncNow = useApp((s) => s.syncNow);
  const removeAccount = useApp((s) => s.removeAccount);
  const connecting = useApp((s) => s.connect.step !== "idle");
  const [syncing, setSyncing] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const [removing, setRemoving] = useState(false);
  const cals = calendars.filter((c) => c.accountId === account.id);
  const access = accessRows(account.grantedScopes);
  const reauth = account.status === "needs_reauth";
  const busy = syncing || account.status === "syncing";

  return (
    <div className="st-detail__inner">
      <div className="st-dhead">
        <Avatar name={avatarName(account)} color={account.color} src={account.pictureUrl} size={52} />
        <div className="st-dhead__text">
          <span className="st-dhead__email" title={account.email}>{account.email}</span>
          <span className="st-dhead__sub">{accountKind(account)} · {connectedOn(account)}</span>
        </div>
        <StatusBadge account={account} />
      </div>

      {(reauth || account.status === "error") && (
        <div className={`st-alert${reauth ? "" : " st-alert--error"}`} role="alert">
          <Warning size={16} weight="fill" />
          <div>
            <b>{reauth ? "Google sign-in expired" : "Sync failed"}</b>
            <span>{account.lastError ?? (reauth ? "Sign in again to resume syncing this account." : "The last sync didn’t finish.")}</span>
          </div>
          {reauth && <Button variant="secondary" disabled={connecting} onClick={() => reconnectAccount(account.id)}>Reconnect</Button>}
        </div>
      )}

      <div className="st-sep" />

      <section className="st-sec">
        <SectionLabel>Access</SectionLabel>
        <div className="st-box">
          {access.map((r) => (
            <div key={r.title} className="st-access">
              <ShieldCheck size={16} className="st-access__shield" />
              <span><b>{r.title}</b> — {r.scope}</span>
              <Check size={14} weight="bold" className="st-access__check" />
            </div>
          ))}
          {access.length === 0 && <div className="st-access st-access--none">No permissions recorded — reconnect to grant calendar access.</div>}
        </div>
      </section>

      <section className="st-sec">
        <SectionLabel>Sync</SectionLabel>
        <div className="st-sync">
          <SelectButton className="st-select" width={180}
            entries={SYNC_OPTIONS.map((o) => ({ key: String(o.value), label: o.label, selected: o.value === settings.syncIntervalMinutes, onSelect: () => void updateSettings({ syncIntervalMinutes: o.value }) }))}>
            {syncLabel(settings.syncIntervalMinutes)}
          </SelectButton>
          <div className="st-push" title="Needs a public webhook endpoint — coming later">
            <span className="st-disabled" aria-disabled="true"><Toggle on={false} onChange={() => {}} label="Push updates (webhooks)" /></span>
            <div>
              <span>Push updates (webhooks)</span>
              <small>Needs a public webhook endpoint — coming later</small>
            </div>
          </div>
          <Button
            variant="secondary" className="st-syncnow" disabled={busy || reauth}
            icon={busy ? <Spinner size={13} /> : <ArrowsClockwise size={14} />}
            title={reauth ? "Reconnect this account first" : undefined}
            onClick={async () => { setSyncing(true); try { await syncNow(account.id); } finally { setSyncing(false); } }}
          >
            {busy ? "Syncing…" : "Sync now"}
          </Button>
        </div>
      </section>

      <section className="st-sec">
        <SectionLabel>Calendars from this account</SectionLabel>
        <CalendarTable calendars={cals} />
      </section>

      <div className="st-danger">
        <div className="st-sep" />
        {confirming ? (
          <div className="st-danger__row st-danger__row--confirm" role="alertdialog" aria-label="Confirm removal">
            <span className="st-danger__q">Remove <b>{account.email}</b> and its {cals.length} calendar{cals.length === 1 ? "" : "s"} from Calenvyx?</span>
            <div className="st-danger__btns">
              <Button variant="ghost" onClick={() => setConfirming(false)} disabled={removing}>Cancel</Button>
              <button type="button" className="st-danger-solid" disabled={removing} autoFocus
                onClick={async () => { setRemoving(true); try { await removeAccount(account.id); } finally { setRemoving(false); setConfirming(false); } }}>
                {removing ? "Removing…" : "Sign out and remove"}
              </button>
            </div>
          </div>
        ) : (
          <div className="st-danger__row">
            <Button variant="danger" icon={<SignOut size={14} />} onClick={() => setConfirming(true)} className="st-danger__btn">Sign out and remove account</Button>
            <span className="st-danger__caption">Removes this account’s calendars from Calenvyx. Nothing is deleted from Google.</span>
          </div>
        )}
      </div>
    </div>
  );
}
