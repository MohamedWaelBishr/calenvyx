// OWNER: onboarding agent. Sheets for store.connect (waiting / choose / error) — designs 03a / 03b.
import {
  ArrowClockwise, ArrowSquareOut, ArrowsLeftRight, Check, CheckCircle, CrownSimple, Eye, Link, PencilSimple,
  ShieldCheck, WarningCircle,
} from "@phosphor-icons/react";
import { useEffect, useMemo, useState, type ReactNode } from "react";
import { Button, ColorCheckbox, SectionLabel, Sheet, Spinner, type MenuEntry, SelectButton } from "../../components/ui";
import type { AccessRole, AppError, Calendar } from "../../lib/types";
import { toAppError } from "../../lib/api";
import { useApp } from "../../store/app";
import { AppIcon, GoogleG } from "../welcome/brand";
import "./ConnectFlow.css";

export function ConnectFlow() {
  const connect = useApp((s) => s.connect);
  const cancelConnect = useApp((s) => s.cancelConnect);
  const closeConnect = useApp((s) => s.closeConnect);

  // Esc: cancel a pending sign-in / dismiss the chooser. (Scrim clicks are ignored on purpose:
  // the user is busy in the browser and an accidental click shouldn't abort the flow.)
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      if (connect.step === "choose") closeConnect();
      else void cancelConnect();
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [connect.step, cancelConnect, closeConnect]);

  if (connect.step === "choose" && connect.result) return <ChooseStep key={connect.result.account.id} />;
  if (connect.error) return <ErrorStep error={connect.error} />;
  return <WaitingStep />;
}

// ---------------------------------------------------------------- waiting
const PERMISSIONS = [
  "See, edit, create and delete events on your calendars",
  "See the list of your calendars and their colors",
  "See your primary email address",
];

function WaitingStep() {
  const authUrl = useApp((s) => s.connect.authUrl);
  const cancelConnect = useApp((s) => s.cancelConnect);
  const reopenBrowser = useApp((s) => s.reopenBrowser);
  const showToast = useApp((s) => s.showToast);

  const copy = async () => {
    if (!authUrl) return;
    try {
      await navigator.clipboard.writeText(authUrl);
      showToast("Sign-in link copied — paste it into any browser");
    } catch {
      showToast("Couldn’t copy the link to the clipboard.", "error");
    }
  };

  return (
    <Sheet width={560}>
      <div className="cn-body cn-body--center" aria-live="polite">
        <IconTrio />
        <h2 className="cn-title">Finish signing in with Google</h2>
        <p className="cn-text cn-text--center">
          We opened accounts.google.com in your default browser. Choose your account and allow access to connect it.
        </p>
        <div className="cn-waiting">
          <Spinner size={16} />
          {authUrl ? "Waiting for Google…" : "Opening your browser…"}
        </div>
        <div className="cn-block">
          <SectionLabel style={{ padding: "0 2px" }}>Calenvyx will be able to</SectionLabel>
          <div className="cn-list">
            {PERMISSIONS.map((p) => (
              <div key={p} className="cn-perm">
                <span className="cn-perm__check"><Check size={12} weight="bold" /></span>
                {p}
              </div>
            ))}
          </div>
        </div>
        <div className="cn-note"><ShieldCheck size={14} /> Uses Google OAuth with PKCE. Calenvyx never sees your password.</div>
      </div>
      <Footer
        left={<button type="button" className="cn-linkbtn" disabled={!authUrl} onClick={() => void copy()}><Link size={14} /> Copy link</button>}
        right={<>
          <Button variant="ghost" onClick={() => void cancelConnect()}>Cancel</Button>
          <Button variant="secondary" icon={<ArrowSquareOut size={14} />} disabled={!authUrl} onClick={() => void reopenBrowser()}>Open browser again</Button>
        </>}
      />
    </Sheet>
  );
}

function IconTrio({ error }: { error?: boolean }) {
  const dots = <span className={`cn-dots${error ? " cn-dots--still" : ""}`}><i /><i /><i /></span>;
  return (
    <div className="cn-trio" aria-hidden="true">
      <AppIcon size={56} radius={14} iconSize={30} shadow />
      {dots}
      <span className={`cn-trio__mid${error ? " cn-trio__mid--error" : ""}`}>
        {error ? <WarningCircle size={18} weight="bold" /> : <ArrowsLeftRight size={16} />}
      </span>
      {dots}
      <span className="cn-trio__google"><GoogleG size={28} /></span>
    </div>
  );
}

// ---------------------------------------------------------------- error
function errorCopy(err: AppError): { title: string; hint: string | null } {
  switch (err.kind) {
    case "timeout": return { title: "Sign-in timed out", hint: "Google didn’t answer in time. Start again and finish the steps in your browser." };
    case "missingCredentials": return { title: "Google sign-in isn’t configured", hint: "Add GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET to .env in the project folder and restart Calenvyx." };
    case "network": return { title: "Can’t reach Google", hint: "Check your internet connection and try again." };
    case "signInInProgress": return { title: "Another sign-in is still open", hint: "Finish or close the other Google tab, then try again." };
    case "oauth":
      if (/access_denied/i.test(err.message)) return { title: "Access wasn’t granted", hint: "Google reported that access was declined. Calenvyx needs calendar access to show your events — try again and choose “Allow”." };
      return { title: "Couldn’t connect your Google account", hint: null };
    case "keychain": return { title: "Couldn’t save to your Keychain", hint: "macOS refused to store the sign-in token. Unlock your login keychain and try again." };
    default: return { title: "Couldn’t connect your Google account", hint: null };
  }
}

/** Errors raised before Google's token exchange: nothing can have been saved or changed yet. */
const BEFORE_TOKEN_EXCHANGE = new Set<AppError["kind"]>(["cancelled", "timeout", "missingCredentials", "signInInProgress", "oauth"]);

function ErrorStep({ error }: { error: AppError }) {
  const startConnect = useApp((s) => s.startConnect);
  const cancelConnect = useApp((s) => s.cancelConnect);
  const { title, hint } = errorCopy(error);
  return (
    <Sheet width={560}>
      <div className="cn-body cn-body--center" role="alert">
        <IconTrio error />
        <h2 className="cn-title">{title}</h2>
        {hint && <p className="cn-text cn-text--center">{hint}</p>}
        <div className="cn-error">
          <WarningCircle size={15} weight="fill" className="cn-error__icon" />
          <span>{error.message}</span>
        </div>
        {BEFORE_TOKEN_EXCHANGE.has(error.kind) && (
          <div className="cn-note"><ShieldCheck size={14} /> Nothing was changed in your Google account.</div>
        )}
      </div>
      <Footer
        left={<span />}
        right={<>
          <Button variant="ghost" onClick={() => void cancelConnect()}>Cancel</Button>
          <Button variant="primary" icon={<ArrowClockwise size={14} weight="bold" />} onClick={() => void startConnect()}>Try again</Button>
        </>}
      />
    </Sheet>
  );
}

// ---------------------------------------------------------------- choose calendars
const writable = (c: Calendar) => c.accessRole === "owner" || c.accessRole === "writer";

export function RoleBadge({ role, tone = "plain" }: { role: AccessRole; tone?: "plain" | "color" }) {
  const map: Record<AccessRole, { label: string; icon: ReactNode; cls: string }> = {
    owner: { label: "Owner", icon: <CrownSimple size={11} weight="bold" />, cls: "owner" },
    writer: { label: "Editor", icon: <PencilSimple size={11} weight="bold" />, cls: "writer" },
    reader: { label: "Read only", icon: <Eye size={11} weight="bold" />, cls: "reader" },
    freeBusyReader: { label: "Free/busy", icon: <Eye size={11} weight="bold" />, cls: "reader" },
  };
  const m = map[role];
  return <span className={`cn-role cn-role--${tone} cn-role--${m.cls}`}>{m.icon}{m.label}</span>;
}

function ChooseStep() {
  const result = useApp((s) => s.connect.result)!;
  const settings = useApp((s) => s.settings);
  const allCalendars = useApp((s) => s.calendars);
  const finishConnect = useApp((s) => s.finishConnect);
  const closeConnect = useApp((s) => s.closeConnect);
  const { account, reconnected } = result;
  // Prefer the store's copy (fresh after reloadCalendars), fall back to the sign-in result.
  const calendars = useMemo(() => {
    const fresh = allCalendars.filter((c) => c.accountId === account.id);
    return fresh.length ? fresh : result.calendars;
  }, [allCalendars, account.id, result.calendars]);

  const [selected, setSelected] = useState<Set<string>>(() => new Set(result.calendars.filter((c) => c.visible).map((c) => c.id)));
  const writableCals = calendars.filter(writable);
  const currentDefault = allCalendars.find((c) => c.id === settings.defaultCalendarId && writable(c)) ?? null;
  const currentIsElsewhere = currentDefault !== null && currentDefault.accountId !== account.id;
  const [defaultId, setDefaultId] = useState<string | null>(() =>
    (currentDefault && currentDefault.accountId === account.id ? currentDefault.id : null) ??
    (writableCals.find((c) => c.primary) ?? writableCals[0])?.id ?? null);
  const [busy, setBusy] = useState(false);

  const toggle = (id: string) => setSelected((s) => { const n = new Set(s); if (n.has(id)) n.delete(id); else n.add(id); return n; });
  const allOn = calendars.length > 0 && calendars.every((c) => selected.has(c.id));
  const n = calendars.filter((c) => selected.has(c.id)).length;
  const defCal = calendars.find((c) => c.id === defaultId) ?? null;
  const accountLabel = (accId: string) => useApp.getState().accounts.find((a) => a.id === accId)?.email ?? "";

  const entries: MenuEntry[] = [
    ...(currentIsElsewhere ? [
      { key: "keep", label: <span className="cn-opt"><i style={{ background: currentDefault!.color }} />Keep {currentDefault!.name}<em>{accountLabel(currentDefault!.accountId)}</em></span>, selected: defaultId === null, onSelect: () => setDefaultId(null) },
      { key: "sep", separator: true as const },
    ] : []),
    ...writableCals.map((c) => ({
      key: c.id,
      label: <span className="cn-opt"><i style={{ background: c.color }} />{c.name}<em>{account.email}</em></span>,
      selected: c.id === defaultId,
      onSelect: () => setDefaultId(c.id),
    })),
  ];

  const submit = async () => {
    setBusy(true);
    try {
      // finishConnect always closes the sheet. `false` = some choices weren't applied; the store has
      // already shown that error toast, so don't cover it with the success one.
      const ok = await finishConnect(calendars.filter((c) => selected.has(c.id)).map((c) => c.id), defaultId);
      const s = useApp.getState();
      if (s.settingsOpen) useApp.setState({ settingsAccountId: account.id });
      if (ok) s.showToast(reconnected ? `${account.email} reconnected` : `${account.email} added`);
    } catch (e) {
      // Defensive: finishConnect reports its own errors, but never leave the sheet stuck on "choose".
      const s = useApp.getState();
      s.closeConnect();
      s.showToast(toAppError(e).message, "error");
    } finally {
      setBusy(false);
    }
  };

  return (
    <Sheet width={560}>
      <div className="cn-body">
        <div className="cn-done">
          <span className="cn-done__icon"><CheckCircle size={30} weight="fill" /></span>
          <div className="cn-done__text">
            <h2 className="cn-title cn-title--left">{account.email} is {reconnected ? "reconnected" : "connected"}</h2>
            <p className="cn-text">
              {reconnected
                ? "Sign-in renewed — syncing picks up where it left off. Check which calendars appear in Calenvyx."
                : "Pick which calendars appear in Calenvyx. You can change this anytime in Settings."}
            </p>
          </div>
        </div>

        <div className="cn-block">
          <div className="cn-block__head">
            <SectionLabel>Calendars</SectionLabel>
            <span className="cn-count">
              {n} of {calendars.length} selected
              <button type="button" className="cn-textbtn" onClick={() => setSelected(allOn ? new Set() : new Set(calendars.map((c) => c.id)))}>
                {allOn ? "Select none" : "Select all"}
              </button>
            </span>
          </div>
          <div className="cn-list cn-list--scroll" role="group" aria-label="Calendars to show">
            {calendars.map((c) => {
              const on = selected.has(c.id);
              return (
                <div key={c.id} className={`cn-cal${on ? "" : " cn-cal--off"}`} onClick={() => toggle(c.id)}>
                  <ColorCheckbox checked={on} color={c.color} onChange={() => toggle(c.id)} title={on ? "Hide" : "Show"} />
                  <span className="cn-cal__dot" style={{ background: c.color }} />
                  <span className="cn-cal__name">{c.name}</span>
                  <RoleBadge role={c.accessRole} />
                </div>
              );
            })}
            {calendars.length === 0 && <div className="cn-empty">This account has no calendars yet.</div>}
          </div>
        </div>

        {writableCals.length > 0 && (
          <div className="cn-field">
            <span className="cn-field__label">Default calendar for new events</span>
            <SelectButton className="cn-select" entries={entries} width={496}>
              {defCal ? (
                <span className="cn-opt"><i style={{ background: defCal.color }} />{defCal.name}<em>{account.email}</em></span>
              ) : currentDefault ? (
                <span className="cn-opt"><i style={{ background: currentDefault.color }} />{currentDefault.name}<em>{accountLabel(currentDefault.accountId)} · unchanged</em></span>
              ) : <span className="cn-opt">Choose a calendar</span>}
            </SelectButton>
            <span className="cn-field__hint">New events you create in Calenvyx go here unless you pick another calendar.</span>
          </div>
        )}
      </div>
      <Footer
        left={<Button variant="secondary" onClick={closeConnect}>Back</Button>}
        right={
          <Button variant="primary" disabled={busy} onClick={() => void submit()}>
            {n === 0 ? "Continue without calendars" : `Add ${n} calendar${n === 1 ? "" : "s"}`}
          </Button>
        }
      />
    </Sheet>
  );
}

function Footer({ left, right }: { left: ReactNode; right: ReactNode }) {
  return (
    <div className="cn-foot">
      {left}
      <div className="cn-foot__right">{right}</div>
    </div>
  );
}
