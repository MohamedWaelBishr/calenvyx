// Backend facade. In the Tauri webview it calls Rust commands; in a plain browser (vite dev) or when
// demo mode is on it uses the in-memory mock backend (src/lib/mockBackend.ts) with sample data.
import type {
  Account, AppError, AppStatus, Calendar, CalendarEvent, CalendarPatch, DataChangedPayload,
  EventDraft, ResponseStatus, Settings, SignInResult, SignInStarted, SyncStatusPayload,
} from "./types";

export interface Backend {
  readonly kind: "tauri" | "mock";
  getAppStatus(): Promise<AppStatus>;
  listAccounts(): Promise<Account[]>;
  /** loginHint = email to pre-select in Google's account chooser (reconnecting an account). */
  beginSignIn(loginHint?: string | null): Promise<SignInStarted>;
  awaitSignIn(): Promise<SignInResult>;
  cancelSignIn(): Promise<void>;
  removeAccount(accountId: string): Promise<void>;
  listCalendars(): Promise<Calendar[]>;
  updateCalendar(calendarId: string, patch: CalendarPatch): Promise<Calendar>;
  /** Events of visible calendars overlapping [start, end) — RFC3339 strings. */
  listEvents(start: string, end: string): Promise<CalendarEvent[]>;
  getEvent(eventId: string): Promise<CalendarEvent>;
  createEvent(draft: EventDraft): Promise<CalendarEvent>;
  /**
   * `base` = the draft as the editor originally built it. Only fields that differ from it are sent to Google,
   * so edits made elsewhere since (e.g. guests added on the web) aren't reverted.
   */
  updateEvent(eventId: string, draft: EventDraft, base?: EventDraft | null): Promise<CalendarEvent>;
  deleteEvent(eventId: string): Promise<void>;
  respondToEvent(eventId: string, response: ResponseStatus): Promise<CalendarEvent>;
  syncNow(accountId?: string | null): Promise<void>;
  getSettings(): Promise<Settings>;
  updateSettings(settings: Settings): Promise<Settings>;
  openUrl(url: string): Promise<void>;
  onSyncStatus(cb: (p: SyncStatusPayload) => void): Promise<() => void>;
  onDataChanged(cb: (p: DataChangedPayload) => void): Promise<() => void>;
}

export const isTauri = (): boolean =>
  typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;

const DEMO_KEY = "calenvyx.demoMode";
export const isDemoMode = (): boolean => {
  try {
    return !isTauri() || localStorage.getItem(DEMO_KEY) === "1";
  } catch {
    return !isTauri();
  }
};
export const setDemoMode = (on: boolean) => {
  try {
    if (on) localStorage.setItem(DEMO_KEY, "1");
    else localStorage.removeItem(DEMO_KEY);
  } catch {
    /* ignore */
  }
};

/** Normalizes anything thrown by invoke into an AppError. */
export function toAppError(e: unknown): AppError {
  if (e && typeof e === "object" && "kind" in e && "message" in e) {
    const o = e as Partial<AppError>;
    return { kind: o.kind ?? "other", message: String(o.message), accountId: o.accountId ?? null } as AppError;
  }
  return { kind: "other", message: e instanceof Error ? e.message : String(e), accountId: null };
}

async function tauriBackend(): Promise<Backend> {
  const { invoke } = await import("@tauri-apps/api/core");
  const { listen } = await import("@tauri-apps/api/event");
  const { openUrl } = await import("@tauri-apps/plugin-opener");
  const call = async <T>(cmd: string, args?: Record<string, unknown>): Promise<T> => {
    try {
      return await invoke<T>(cmd, args);
    } catch (e) {
      throw toAppError(e);
    }
  };
  return {
    kind: "tauri",
    getAppStatus: () => call("get_app_status"),
    listAccounts: () => call("list_accounts"),
    beginSignIn: (loginHint) => call("begin_sign_in", { loginHint: loginHint ?? null }),
    awaitSignIn: () => call("await_sign_in"),
    cancelSignIn: () => call("cancel_sign_in"),
    removeAccount: (accountId) => call("remove_account", { accountId }),
    listCalendars: () => call("list_calendars"),
    updateCalendar: (calendarId, patch) => call("update_calendar", { calendarId, patch }),
    listEvents: (start, end) => call("list_events", { start, end }),
    getEvent: (eventId) => call("get_event", { eventId }),
    createEvent: (draft) => call("create_event", { draft }),
    updateEvent: (eventId, draft, base) => call("update_event", { eventId, draft, base: base ?? null }),
    deleteEvent: (eventId) => call("delete_event", { eventId }),
    respondToEvent: (eventId, response) => call("respond_to_event", { eventId, response }),
    syncNow: (accountId) => call("sync_now", { accountId: accountId ?? null }),
    getSettings: () => call("get_settings"),
    updateSettings: (settings) => call("update_settings", { settings }),
    openUrl: (url) => openUrl(url),
    onSyncStatus: (cb) => listen<SyncStatusPayload>("calenvyx://sync-status", (e) => cb(e.payload)),
    onDataChanged: (cb) => listen<DataChangedPayload>("calenvyx://data-changed", (e) => cb(e.payload)),
  };
}

let backendPromise: Promise<Backend> | null = null;

export function getBackend(): Promise<Backend> {
  if (!backendPromise) {
    const p: Promise<Backend> = isDemoMode()
      ? import("./mockBackend").then((m) => m.createMockBackend())
      : tauriBackend();
    // A failed build (e.g. a dynamic import that rejected) must not stay cached until reload.
    const guarded: Promise<Backend> = p.catch((e: unknown) => {
      if (backendPromise === guarded) backendPromise = null;
      throw e;
    });
    backendPromise = guarded;
  }
  return backendPromise;
}

/** Used when the user toggles demo mode: next getBackend() call rebuilds. */
export function resetBackend() {
  backendPromise = null;
}
