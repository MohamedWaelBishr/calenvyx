// Root: boots the store and picks the top-level screen. OWNER: integrator.
import { useEffect, useRef } from "react";
import { useApp } from "./store/app";
import { AppShell } from "./features/shell/AppShell";
import { Welcome } from "./features/welcome/Welcome";
import { ConnectFlow } from "./features/connect/ConnectFlow";
import { SettingsWindow } from "./features/settings/SettingsWindow";
import { Toast } from "./features/feedback/Toast";
import { applyDevScene } from "./lib/devScenes";
import { Button } from "./components/ui";

export function App() {
  const init = useApp((s) => s.init);
  const ready = useApp((s) => s.ready);
  const hasAccounts = useApp((s) => s.accounts.length > 0);
  const connectStep = useApp((s) => s.connect.step);
  const settingsOpen = useApp((s) => s.settingsOpen);
  const fatal = useApp((s) => s.fatal);
  const retryInit = useApp((s) => s.retryInit);

  const booted = useRef(false);
  useEffect(() => {
    if (booted.current) return; // StrictMode runs effects twice in dev
    booted.current = true;
    void init().then(applyDevScene);
  }, [init]);

  if (!ready) return <div style={{ height: "100%", background: "var(--surface)" }} data-tauri-drag-region />;

  if (fatal) {
    return (
      <div
        data-tauri-drag-region
        style={{ height: "100%", background: "var(--surface)", display: "flex", flexDirection: "column", alignItems: "center", justifyContent: "center", gap: 12, padding: 32, textAlign: "center" }}
      >
        <div style={{ fontSize: 15, fontWeight: 600, color: "var(--text-primary)" }}>Calenvyx couldn’t start</div>
        <div role="alert" style={{ maxWidth: 420, color: "var(--text-secondary)", userSelect: "text", WebkitUserSelect: "text" }}>{fatal.message}</div>
        <Button className="no-drag" variant="primary" onClick={() => void retryInit().then(applyDevScene)}>Try again</Button>
      </div>
    );
  }

  return (
    <>
      {hasAccounts ? <AppShell /> : <Welcome />}
      {connectStep !== "idle" && <ConnectFlow />}
      {settingsOpen && <SettingsWindow />}
      <Toast />
    </>
  );
}
