// Dev-only scene presets for screenshots / visual QA in a plain browser (mock backend).
// Usage: http://localhost:<port>/?view=week&date=2026-12-01&theme=dark&scene=settings
//   view   = day | week | month | year
//   date   = YYYY-MM-DD (cursor)
//   theme  = light | dark
//   palette = palette id (src/lib/palettes) applied to the chosen theme, e.g. theme=dark&palette=calenvyx
//   select = substring of an event title → selects it (Day view shows it in the inspector)
//   scene  = welcome | connect-waiting | connect-choose | connect-error | settings | composer | composer-edit
// Only applied when the mock backend is active.
import { fromDateKey } from "./dates";
import type { ViewMode } from "./types";
import { useApp } from "../store/app";

export async function applyDevScene(): Promise<void> {
  const s = useApp.getState();
  if (s.backendKind !== "mock") return;
  const p = new URLSearchParams(window.location.search);
  if (![...p.keys()].length) return;
  // Screenshots must not catch color transitions mid-way (e.g. the accent still fading from the default).
  const still = document.createElement("style");
  still.textContent = "*, *::before, *::after { transition: none !important; }";
  document.head.appendChild(still);

  const theme = p.get("theme");
  if (theme === "light" || theme === "dark") await s.updateSettings({ theme });
  const palette = p.get("palette");
  if (palette) {
    const mode = useApp.getState().resolvedTheme;
    await useApp.getState().updateSettings(mode === "light" ? { lightPalette: palette } : { darkPalette: palette });
  }

  const view = p.get("view") as ViewMode | null;
  const date = p.get("date");
  if (view || date) useApp.getState().goToDate(date ? fromDateKey(date) : fromDateKey(useApp.getState().cursor), view ?? undefined);
  await useApp.getState().reloadEvents();

  const select = p.get("select")?.toLowerCase();
  if (select) {
    const ev = useApp.getState().events.find((e) => e.title.toLowerCase().includes(select));
    if (ev) useApp.getState().selectEvent(ev.id);
  }

  const st = useApp.getState();
  switch (p.get("scene")) {
    case "welcome":
      useApp.setState({ accounts: [] });
      break;
    case "connect-waiting":
      useApp.setState({ connect: { step: "waiting", authUrl: "https://accounts.google.com/o/oauth2/v2/auth?client_id=demo", result: null, error: null } });
      break;
    case "connect-error":
      useApp.setState({ connect: { step: "waiting", authUrl: "https://accounts.google.com/o/oauth2/v2/auth?client_id=demo", result: null, error: { kind: "oauth", message: "Google returned an error: access_denied", accountId: null } } });
      break;
    case "connect-choose": {
      const acc = st.accounts.find((a) => a.email.includes("gmail")) ?? st.accounts[0];
      if (acc) {
        const calendars = st.calendars.filter((c) => c.accountId === acc.id);
        useApp.setState({ connect: { step: "choose", authUrl: null, result: { account: acc, calendars, reconnected: false }, error: null } });
      }
      break;
    }
    case "settings":
      st.openSettings("accounts");
      break;
    case "composer": {
      const d = fromDateKey(st.cursor);
      d.setDate(d.getDate() + 1);
      d.setHours(14, 0, 0, 0);
      const e = new Date(d); e.setHours(15);
      const { toRfc3339 } = await import("./dates");
      st.openComposer({ title: "Product sync", start: toRfc3339(d), end: toRfc3339(e) });
      break;
    }
    case "composer-edit": {
      const ev = st.events.find((e) => !e.allDay);
      if (ev) st.openEditor(ev.id);
      break;
    }
  }
}
