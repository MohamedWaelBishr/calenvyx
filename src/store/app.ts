// Central app store (zustand). Features read state with selectors and call actions; they never call
// the backend directly (except mockBackend internals). OWNER: integrator — extend, don't fork.
import { addMinutes } from "date-fns";
import { create } from "zustand";
import { getBackend, isDemoMode, resetBackend, setDemoMode, toAppError, type Backend } from "../lib/api";
import { DEFAULT_PALETTE_ID, applyPalette, findPalette, rememberAppearance } from "../lib/palettes";
import { atMinutes, fromDateKey, minutesOfDay, stepCursor, toDateKey, toRfc3339, viewRange } from "../lib/dates";
import type {
  Account, AppError, AppStatus, Calendar, CalendarEvent, CalendarPatch, EventDraft,
  ResponseStatus, Settings, SignInResult, ViewMode,
} from "../lib/types";
import type { Anchor } from "../components/ui";

export type SettingsTab = "general" | "appearance" | "accounts" | "calendars" | "notifications" | "advanced";

export interface ComposerState {
  mode: "create" | "edit";
  eventId: string | null;
  draft: EventDraft;
  /** Edit mode: the draft as originally built from the event (sent as `base` so only real changes are patched). */
  base: EventDraft | null;
  /** Screen rect of the thing the popover points at (time-grid slot, event block, month cell). */
  anchor: Anchor | null;
}

export type ConnectStep = "idle" | "waiting" | "choose";
export interface ConnectState {
  step: ConnectStep;
  authUrl: string | null;
  result: SignInResult | null;
  error: AppError | null;
}

export interface Toast { id: number; message: string; kind: "info" | "error" }

const DEFAULT_SETTINGS: Settings = { syncIntervalMinutes: 5, theme: "system", weekStartsOn: 0, defaultCalendarId: null, pushUpdates: false, lightPalette: DEFAULT_PALETTE_ID, darkPalette: DEFAULT_PALETTE_ID };

export interface AppStore {
  // ---- boot ----
  ready: boolean;
  backendKind: Backend["kind"] | null;
  demo: boolean;
  status: AppStatus | null;
  fatal: AppError | null;

  // ---- data ----
  accounts: Account[];
  calendars: Calendar[];
  settings: Settings;
  events: CalendarEvent[];
  loadingEvents: boolean;

  // ---- navigation ----
  view: ViewMode;
  /** Focus date "YYYY-MM-DD". */
  cursor: string;
  /** Epoch ms, refreshed every 30 s (drives the now-line and "today"). */
  now: number;
  searchQuery: string;
  sidebarCollapsed: boolean;

  // ---- UI overlays ----
  selectedEventId: string | null;
  composer: ComposerState | null;
  settingsOpen: boolean;
  settingsTab: SettingsTab;
  settingsAccountId: string | null;
  connect: ConnectState;
  toast: Toast | null;
  /** Resolved theme actually applied ("system" resolved via prefers-color-scheme). */
  resolvedTheme: "light" | "dark";
  /** "<theme>:<palette id>" of the applied chrome palette — a memo key for palette-dependent colors. */
  paletteKey: string;

  // ---- actions ----
  init(): Promise<void>;
  /** After a boot failure (`fatal`): rebuild the backend and boot again. */
  retryInit(): Promise<void>;
  reloadAccounts(): Promise<void>;
  reloadCalendars(): Promise<void>;
  reloadEvents(): Promise<void>;

  setView(view: ViewMode): void;
  goToday(): void;
  goPrev(): void;
  goNext(): void;
  goToDate(date: Date, view?: ViewMode): void;
  setSearchQuery(q: string): void;
  toggleSidebar(): void;

  selectEvent(id: string | null): void;
  openComposer(init: Partial<EventDraft> & { start?: string; end?: string }, anchor?: Anchor | null): void;
  openEditor(eventId: string, anchor?: Anchor | null): void;
  updateComposerDraft(patch: Partial<EventDraft>): void;
  closeComposer(): void;
  saveComposer(): Promise<boolean>;
  deleteEvent(eventId: string): Promise<void>;
  respond(eventId: string, response: ResponseStatus): Promise<void>;
  /** Drag-move / resize: optimistic local update, then persists via updateEvent. */
  moveEvent(eventId: string, start: string, end: string): Promise<void>;
  openUrl(url: string): Promise<void>;

  toggleCalendarVisible(calendarId: string): Promise<void>;
  updateCalendar(calendarId: string, patch: CalendarPatch): Promise<void>;

  /** Pass an account id to reconnect that account (pre-selects it in Google's chooser). */
  startConnect(reconnectAccountId?: string | null): Promise<void>;
  reopenBrowser(): Promise<void>;
  cancelConnect(): Promise<void>;
  /** After "choose": persist visibility choices + default calendar, close the flow. */
  finishConnect(visibleIds: string[], defaultCalendarId: string | null): Promise<boolean>;
  closeConnect(): void;

  removeAccount(accountId: string): Promise<void>;
  syncNow(accountId?: string | null): Promise<void>;
  updateSettings(patch: Partial<Settings>): Promise<void>;
  openSettings(tab?: SettingsTab, accountId?: string | null): void;
  closeSettings(): void;

  enableDemo(): Promise<void>;
  disableDemo(): Promise<void>;
  showToast(message: string, kind?: Toast["kind"]): void;
}

let backend: Backend | null = null;
const be = async () => (backend ??= await getBackend());
let toastSeq = 0;
let eventsReqSeq = 0;
let connectAttempt = 0;
let unsubs: (() => void)[] = [];

const mq = typeof window !== "undefined" ? window.matchMedia("(prefers-color-scheme: dark)") : null;
function resolveTheme(t: Settings["theme"]): "light" | "dark" {
  if (t === "system") return mq?.matches ? "dark" : "light";
  return t;
}
/** Sets <html data-theme> and the chosen palette for that theme (CSS variables); remembers both for the next boot. */
function applyTheme(theme: "light" | "dark", settings: Settings): string {
  const p = findPalette(theme, theme === "light" ? settings.lightPalette : settings.darkPalette);
  if (typeof document !== "undefined") {
    document.documentElement.dataset.theme = theme;
    applyPalette(p);
    rememberAppearance(settings);
  }
  return `${theme}:${p.id}`;
}
/** Store fields for these settings, with their theme + palette applied to the document. */
function settingsState(settings: Settings): Pick<AppStore, "settings" | "resolvedTheme" | "paletteKey"> {
  const resolvedTheme = resolveTheme(settings.theme);
  return { settings, resolvedTheme, paletteKey: applyTheme(resolvedTheme, settings) };
}
// Settings saves run one at a time, in order (a fast run of changes — arrow keys through the palette
// picker — must not reach the backend out of order), and only the newest save's answer updates the store.
let settingsQueue: Promise<unknown> = Promise.resolve();
let settingsSeq = 0;
/** Last settings the backend confirmed: what a failed save reverts to. */
let confirmedSettings: Settings = DEFAULT_SETTINGS;

/** Writable calendar used for new events: settings default → primary writable visible → any writable. */
export function defaultWritableCalendar(calendars: Calendar[], settings: Settings): Calendar | null {
  const writable = calendars.filter((c) => c.accessRole === "owner" || c.accessRole === "writer");
  return (
    writable.find((c) => c.id === settings.defaultCalendarId) ??
    writable.find((c) => c.primary && c.visible) ??
    writable.find((c) => c.visible) ??
    writable[0] ??
    null
  );
}

export const useApp = create<AppStore>((set, get) => ({
  ready: false,
  backendKind: null,
  demo: isDemoMode(),
  status: null,
  fatal: null,

  accounts: [],
  calendars: [],
  settings: DEFAULT_SETTINGS,
  events: [],
  loadingEvents: false,

  view: "week",
  cursor: toDateKey(new Date()),
  now: Date.now(),
  searchQuery: "",
  sidebarCollapsed: false,

  selectedEventId: null,
  composer: null,
  settingsOpen: false,
  settingsTab: "accounts",
  settingsAccountId: null,
  connect: { step: "idle", authUrl: null, result: null, error: null },
  toast: null,
  resolvedTheme: "light",
  paletteKey: "light:calenvyx",

  async init() {
    unsubs.forEach((u) => u());
    unsubs = [];
    try {
      backend = await getBackend();
      const b = backend;
      // Subscribe first so sync-status / data-changed events emitted while we load (the background
      // sync starts a few seconds after launch) are not dropped. Handlers only touch get()/set().
      unsubs.push(await b.onSyncStatus((p) => {
        set((s) => ({ accounts: s.accounts.map((a) => (a.id === p.accountId ? { ...a, status: p.status, lastSyncedAt: p.lastSyncedAt ?? a.lastSyncedAt, lastError: p.error } : a)) }));
      }));
      unsubs.push(await b.onDataChanged((p) => {
        if (p.accounts) void get().reloadAccounts();
        if (p.calendars) void get().reloadCalendars();
        if (p.events || p.calendars) void get().reloadEvents();
      }));
      const tick = setInterval(() => set({ now: Date.now() }), 30_000);
      unsubs.push(() => clearInterval(tick));

      const [status, settings] = await Promise.all([b.getAppStatus(), b.getSettings()]);
      confirmedSettings = settings;
      settingsSeq++; // an in-flight save from before this (re)init must not overwrite what was just loaded
      set({ status, ...settingsState(settings), backendKind: b.kind, demo: b.kind === "mock", fatal: null });
      // Mac switched light/dark while "System" is selected → apply the other mode's palette.
      // (Registered after settings load so it never applies the defaults over the restored palette.)
      const onScheme = () => set(settingsState(get().settings));
      mq?.addEventListener("change", onScheme);
      unsubs.push(() => mq?.removeEventListener("change", onScheme));
      await Promise.all([get().reloadAccounts(), get().reloadCalendars()]);
      set({ ready: true });
      // Events load in the background: list_events may have to fetch uncached ranges from Google,
      // which must not keep the window blank. reloadEvents handles its own errors / loading flag.
      void get().reloadEvents();
    } catch (e) {
      // Don't cache a rejected/broken backend: a retry must rebuild it.
      resetBackend();
      backend = null;
      set({ fatal: toAppError(e), ready: true });
    }
  },
  async retryInit() {
    resetBackend();
    backend = null;
    set({ fatal: null, ready: false });
    await get().init();
  },

  async reloadAccounts() {
    const b = await be();
    const [accounts, status] = await Promise.all([b.listAccounts(), b.getAppStatus()]);
    set({ accounts, status });
  },
  async reloadCalendars() {
    const b = await be();
    set({ calendars: await b.listCalendars() });
  },
  async reloadEvents() {
    const b = await be();
    const { view, cursor, settings } = get();
    const { start, end } = viewRange(view, fromDateKey(cursor), settings.weekStartsOn);
    const seq = ++eventsReqSeq;
    set({ loadingEvents: true });
    try {
      const events = await b.listEvents(toRfc3339(start), toRfc3339(end));
      if (seq === eventsReqSeq) set({ events: events.filter((e) => e.status !== "cancelled") });
    } catch (e) {
      if (seq === eventsReqSeq) get().showToast(toAppError(e).message, "error");
    } finally {
      if (seq === eventsReqSeq) set({ loadingEvents: false });
    }
  },

  setView(view) {
    set({ view, selectedEventId: view === "day" ? get().selectedEventId : null });
    void get().reloadEvents();
  },
  goToday() {
    set({ cursor: toDateKey(new Date()) });
    void get().reloadEvents();
  },
  goPrev() {
    const { view, cursor } = get();
    set({ cursor: toDateKey(stepCursor(view, fromDateKey(cursor), -1)) });
    void get().reloadEvents();
  },
  goNext() {
    const { view, cursor } = get();
    set({ cursor: toDateKey(stepCursor(view, fromDateKey(cursor), 1)) });
    void get().reloadEvents();
  },
  goToDate(date, view) {
    set({ cursor: toDateKey(date), ...(view ? { view } : {}) });
    void get().reloadEvents();
  },
  setSearchQuery(q) { set({ searchQuery: q }); },
  toggleSidebar() { set((s) => ({ sidebarCollapsed: !s.sidebarCollapsed })); },

  selectEvent(id) { set({ selectedEventId: id }); },

  openComposer(init, anchor = null) {
    const { calendars, settings } = get();
    const cal = defaultWritableCalendar(calendars, settings);
    const now = new Date();
    const rounded = atMinutes(now, Math.ceil(minutesOfDay(now) / 30) * 30);
    const start = init.start ?? toRfc3339(rounded);
    const end = init.end ?? toRfc3339(addMinutes(new Date(start), 60));
    const draft: EventDraft = {
      calendarId: init.calendarId ?? cal?.id ?? "",
      title: init.title ?? "",
      description: init.description ?? null,
      location: init.location ?? null,
      start, end,
      allDay: init.allDay ?? false,
      timeZone: init.timeZone ?? Intl.DateTimeFormat().resolvedOptions().timeZone,
      recurrence: init.recurrence ?? [],
      attendees: init.attendees ?? [],
      addMeet: init.addMeet ?? false,
      reminderMinutes: init.reminderMinutes ?? null,
    };
    set({ composer: { mode: "create", eventId: null, draft, base: null, anchor } });
  },
  openEditor(eventId, anchor = null) {
    const e = get().events.find((x) => x.id === eventId);
    if (!e) return;
    const draft: EventDraft = {
      calendarId: e.calendarId, title: e.title, description: e.description, location: e.location,
      start: e.start, end: e.end, allDay: e.allDay, timeZone: e.timeZone, recurrence: e.recurrence,
      attendees: e.attendees.filter((a) => !a.self).map((a) => a.email), addMeet: false,
      // Keep [] as-is ("no reminders"); null would mean "use calendar defaults" and re-enable them.
      reminderMinutes: e.reminderMinutes,
    };
    set({ composer: { mode: "edit", eventId, draft, base: draft, anchor } });
  },
  updateComposerDraft(patch) {
    const c = get().composer;
    if (c) set({ composer: { ...c, draft: { ...c.draft, ...patch } } });
  },
  closeComposer() { set({ composer: null }); },
  async saveComposer() {
    const c = get().composer;
    if (!c) return false;
    const draft = { ...c.draft, title: c.draft.title.trim() || "(No title)" };
    if (!draft.calendarId) { get().showToast("Pick a calendar for this event.", "error"); return false; }
    try {
      const b = await be();
      const saved = c.mode === "create" ? await b.createEvent(draft) : await b.updateEvent(c.eventId!, draft, c.base);
      set({ composer: null, selectedEventId: saved.id });
      await get().reloadEvents();
      get().showToast(c.mode === "create" ? "Event created" : "Event updated");
      return true;
    } catch (e) {
      get().showToast(toAppError(e).message, "error");
      return false;
    }
  },
  async deleteEvent(eventId) {
    try {
      await (await be()).deleteEvent(eventId);
      set((s) => ({ events: s.events.filter((e) => e.id !== eventId), selectedEventId: s.selectedEventId === eventId ? null : s.selectedEventId, composer: null }));
      get().showToast("Event deleted");
    } catch (e) {
      get().showToast(toAppError(e).message, "error");
    }
  },
  async respond(eventId, response) {
    try {
      const updated = await (await be()).respondToEvent(eventId, response);
      set((s) => ({ events: s.events.map((e) => (e.id === eventId ? updated : e)) }));
    } catch (e) {
      get().showToast(toAppError(e).message, "error");
    }
  },

  async moveEvent(eventId, start, end) {
    const e = get().events.find((x) => x.id === eventId);
    if (!e) return;
    set((s) => ({ events: s.events.map((x) => (x.id === eventId ? { ...x, start, end } : x)) }));
    try {
      const base: EventDraft = {
        calendarId: e.calendarId, title: e.title, description: e.description, location: e.location,
        start: e.start, end: e.end, allDay: e.allDay, timeZone: e.timeZone, recurrence: e.recurrence,
        attendees: e.attendees.filter((a) => !a.self).map((a) => a.email), addMeet: false,
        reminderMinutes: e.reminderMinutes,
      };
      // Only the times differ from `base`, so a drag patches nothing else.
      const saved = await (await be()).updateEvent(eventId, { ...base, start, end }, base);
      set((s) => ({ events: s.events.map((x) => (x.id === eventId ? saved : x)) }));
    } catch (err) {
      // Roll back only this event, and only if it still holds this call's optimistic times —
      // navigation/reloads/newer drags since then must not be clobbered by a stale snapshot.
      set((s) => ({ events: s.events.map((x) => (x.id === eventId && x.start === start && x.end === end ? e : x)) }));
      get().showToast(toAppError(err).message, "error");
    }
  },
  async openUrl(url) {
    try { await (await be()).openUrl(url); } catch (e) { get().showToast(toAppError(e).message, "error"); }
  },

  async toggleCalendarVisible(calendarId) {
    const cal = get().calendars.find((c) => c.id === calendarId);
    if (cal) await get().updateCalendar(calendarId, { visible: !cal.visible });
  },
  async updateCalendar(calendarId, patch) {
    // optimistic
    set((s) => ({ calendars: s.calendars.map((c) => (c.id === calendarId ? { ...c, ...patch } : c)) }));
    try {
      const updated = await (await be()).updateCalendar(calendarId, patch);
      set((s) => ({ calendars: s.calendars.map((c) => (c.id === calendarId ? updated : c)) }));
      if (patch.visible !== undefined || patch.color !== undefined) await get().reloadEvents();
    } catch (e) {
      get().showToast(toAppError(e).message, "error");
      await get().reloadCalendars();
    }
  },

  async startConnect(reconnectAccountId) {
    const b = await be();
    const my = ++connectAttempt; // results of superseded/cancelled attempts are ignored
    const hint = reconnectAccountId ? (get().accounts.find((a) => a.id === reconnectAccountId)?.email ?? null) : null;
    set({ connect: { step: "waiting", authUrl: null, result: null, error: null } });
    try {
      const { authUrl } = await b.beginSignIn(hint);
      if (my !== connectAttempt) return;
      set((s) => ({ connect: { ...s.connect, authUrl } }));
      const result = await b.awaitSignIn();
      if (my !== connectAttempt) {
        // The user cancelled after consenting: the account may still have been saved — show it, don't reopen the flow.
        await Promise.all([get().reloadAccounts(), get().reloadCalendars()]);
        return;
      }
      set({ connect: { step: "choose", authUrl, result, error: null } });
      await Promise.all([get().reloadAccounts(), get().reloadCalendars()]);
    } catch (e) {
      if (my !== connectAttempt) return;
      const err = toAppError(e);
      if (err.kind === "cancelled") set({ connect: { step: "idle", authUrl: null, result: null, error: null } });
      else set((s) => ({ connect: { ...s.connect, error: err } }));
    }
  },
  async reopenBrowser() {
    const url = get().connect.authUrl;
    if (url) await (await be()).openUrl(url);
  },
  async cancelConnect() {
    connectAttempt++;
    try { await (await be()).cancelSignIn(); } catch { /* already finished */ }
    set({ connect: { step: "idle", authUrl: null, result: null, error: null } });
  },
  async finishConnect(visibleIds, defaultCalendarId) {
    const result = get().connect.result;
    let ok = true;
    try {
      if (result) {
        const b = await be();
        // Use the live calendar list (a background sync may have refreshed ids/flags since sign-in).
        const live = get().calendars.filter((c) => c.accountId === result.account.id);
        for (const cal of live.length ? live : result.calendars) {
          const visible = visibleIds.includes(cal.id);
          if (cal.visible === visible) continue;
          try {
            await b.updateCalendar(cal.id, { visible });
          } catch (e) {
            const err = toAppError(e);
            if (err.kind !== "notFound") { ok = false; get().showToast(err.message, "error"); }
          }
        }
        if (defaultCalendarId) await get().updateSettings({ defaultCalendarId });
      }
    } catch (e) {
      ok = false;
      get().showToast(toAppError(e).message, "error");
    } finally {
      connectAttempt++;
      set({ connect: { step: "idle", authUrl: null, result: null, error: null } });
      await get().reloadCalendars();
      await get().reloadEvents();
    }
    return ok;
  },
  closeConnect() {
    connectAttempt++;
    set({ connect: { step: "idle", authUrl: null, result: null, error: null } });
  },

  async removeAccount(accountId) {
    try {
      await (await be()).removeAccount(accountId);
      await Promise.all([get().reloadAccounts(), get().reloadCalendars()]);
      await get().reloadEvents();
      set((s) => ({ settingsAccountId: s.settingsAccountId === accountId ? (s.accounts[0]?.id ?? null) : s.settingsAccountId }));
      get().showToast("Account removed");
    } catch (e) {
      get().showToast(toAppError(e).message, "error");
    }
  },
  async syncNow(accountId) {
    try {
      await (await be()).syncNow(accountId ?? null);
      await get().reloadAccounts();
      await get().reloadEvents();
    } catch (e) {
      get().showToast(toAppError(e).message, "error");
    }
  },
  async updateSettings(patch) {
    const next = { ...get().settings, ...patch };
    set(settingsState(next)); // optimistic: theme/palette switch at once
    const seq = ++settingsSeq;
    const save = settingsQueue.then(async () => (await be()).updateSettings(next));
    settingsQueue = save.catch(() => undefined);
    try {
      const saved = await save;
      confirmedSettings = saved;
      // The backend may have sanitized values (unknown palette id → default, clamped interval).
      if (seq === settingsSeq) set(settingsState(saved));
      if (patch.weekStartsOn !== undefined) await get().reloadEvents();
    } catch (e) {
      if (seq === settingsSeq) {
        const weekChanged = get().settings.weekStartsOn !== confirmedSettings.weekStartsOn;
        set(settingsState(confirmedSettings)); // nothing newer is pending: show what is actually saved
        if (weekChanged) void get().reloadEvents();
      }
      get().showToast(toAppError(e).message, "error");
    }
  },
  openSettings(tab = "accounts", accountId = null) {
    set((s) => ({ settingsOpen: true, settingsTab: tab, settingsAccountId: accountId ?? s.settingsAccountId ?? s.accounts[0]?.id ?? null }));
  },
  closeSettings() { set({ settingsOpen: false }); },

  async enableDemo() {
    setDemoMode(true);
    resetBackend();
    backend = null;
    set({ ready: false });
    await get().init();
  },
  async disableDemo() {
    setDemoMode(false);
    resetBackend();
    backend = null;
    set({ ready: false, accounts: [], calendars: [], events: [] });
    await get().init();
  },
  showToast(message, kind = "info") {
    const id = ++toastSeq;
    set({ toast: { id, message, kind } });
    setTimeout(() => { if (get().toast?.id === id) set({ toast: null }); }, kind === "error" ? 6000 : 2800);
  },
}));

// ---- derived selectors ----
export const useCalendarMap = () => {
  const calendars = useApp((s) => s.calendars);
  return new Map(calendars.map((c) => [c.id, c] as const));
};
export const useAccountMap = () => {
  const accounts = useApp((s) => s.accounts);
  return new Map(accounts.map((a) => [a.id, a] as const));
};
/** Events filtered by visible calendars + search query. */
export function selectVisibleEvents(s: Pick<AppStore, "events" | "calendars" | "searchQuery">): CalendarEvent[] {
  const visible = new Set(s.calendars.filter((c) => c.visible).map((c) => c.id));
  const q = s.searchQuery.trim().toLowerCase();
  return s.events.filter((e) => visible.has(e.calendarId) && (!q || e.title.toLowerCase().includes(q) || (e.location ?? "").toLowerCase().includes(q) || (e.description ?? "").toLowerCase().includes(q)));
}
/** Color of an event = per-event override → calendar color. */
export const eventColor = (e: CalendarEvent, cal: Calendar | undefined) => e.color ?? cal?.color ?? "#64748B";
