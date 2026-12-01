// OWNER: onboarding agent. In-memory Backend with demo data (3 accounts, 8 calendars, events around today).
// Used in a plain browser (vite dev) and when the user turns on demo mode.
//
// Model: single events and recurring "masters" live in one map; masters are expanded on read into
// instances with ids "<masterId>_<yyyyMMdd>". Edits/deletes of an instance become per-instance
// overrides / cancellations, like Google's exceptions.
import { addDays, differenceInCalendarDays, differenceInCalendarMonths, parseISO, startOfDay, startOfWeek } from "date-fns";
import type { Backend } from "./api";
import { CALENDAR_SWATCHES } from "./colors";
import { toDateKey, toRfc3339 } from "./dates";
import { buildDemoData, buildSignInAccount } from "./demoData";
import type {
  Account, AppError, AppErrorKind, Attendee, Calendar, CalendarEvent, DataChangedPayload, EventDraft,
  ResponseStatus, Settings, SyncStatusPayload,
} from "./types";

const LATENCY = 120;
const SIGN_IN_DELAY = 2500;
const SYNC_DURATION = 1100;

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const clone = <T,>(v: T): T => structuredClone(v);
const fail = (kind: AppErrorKind, message: string, accountId: string | null = null): AppError => ({ kind, message, accountId });
const compactKey = (d: Date) => toDateKey(d).replace(/-/g, "");
const INSTANCE_RE = /^(.+)_(\d{8})$/;

const cleanStr = (v: string | null | undefined): string | null => (v && v.trim() ? v.trim() : null);
const cleanRec = (r: string[] | undefined): string[] => (r ?? []).map((x) => x.trim()).filter(Boolean);
const sameList = <T,>(a: readonly T[], b: readonly T[]) => a.length === b.length && a.every((x, i) => x === b[i]);

// ---------------------------------------------------------------- recurrence expansion
interface Rule {
  freq: "DAILY" | "WEEKLY" | "MONTHLY" | "YEARLY";
  interval: number;
  byday: number[] | null;
  count: number | null;
  until: Date | null;
}
const WD = ["SU", "MO", "TU", "WE", "TH", "FR", "SA"];

function parseRule(recurrence: string[]): Rule | null {
  const line = recurrence.find((r) => r.startsWith("RRULE:"));
  if (!line) return null;
  const parts = Object.fromEntries(line.slice(6).split(";").map((p) => p.split("=") as [string, string]));
  const freq = parts.FREQ as Rule["freq"];
  if (!["DAILY", "WEEKLY", "MONTHLY", "YEARLY"].includes(freq)) return null;
  let until: Date | null = null;
  if (parts.UNTIL) {
    const u = parts.UNTIL;
    until = new Date(+u.slice(0, 4), +u.slice(4, 6) - 1, +u.slice(6, 8), 23, 59, 59);
  }
  const byday = parts.BYDAY
    ? parts.BYDAY.split(",").map((d) => WD.indexOf(d.replace(/^[-+\d]+/, ""))).filter((n) => n >= 0)
    : null;
  return {
    freq,
    interval: Math.max(1, parseInt(parts.INTERVAL ?? "1", 10) || 1),
    byday: byday && byday.length ? byday : null,
    count: parts.COUNT ? parseInt(parts.COUNT, 10) : null,
    until,
  };
}

function matches(rule: Rule, first: Date, day: Date): boolean {
  switch (rule.freq) {
    case "DAILY":
      return differenceInCalendarDays(day, first) % rule.interval === 0;
    case "WEEKLY": {
      const weeks = differenceInCalendarDays(startOfWeek(day), startOfWeek(first)) / 7;
      const days = rule.byday ?? [first.getDay()];
      return Math.round(weeks) % rule.interval === 0 && days.includes(day.getDay());
    }
    case "MONTHLY":
      return day.getDate() === first.getDate() && differenceInCalendarMonths(day, first) % rule.interval === 0;
    case "YEARLY":
      return day.getDate() === first.getDate() && day.getMonth() === first.getMonth() &&
        (day.getFullYear() - first.getFullYear()) % rule.interval === 0;
  }
}

/** Instances of `master` whose start day falls in [from, to] (local days), sans overrides. */
function expand(master: CalendarEvent, from: Date, to: Date, hardUntil?: string): CalendarEvent[] {
  const rule = parseRule(master.recurrence);
  if (!rule) return [master];
  if (hardUntil) {
    const hu = parseISO(hardUntil);
    hu.setHours(23, 59, 59);
    if (!rule.until || hu < rule.until) rule.until = hu;
  }
  const s = parseISO(master.start);
  const e = parseISO(master.end);
  const first = startOfDay(s);
  const out: CalendarEvent[] = [];
  let n = 0;
  const last = rule.until && rule.until < to ? rule.until : to;
  // Days must be iterated from the first occurrence when COUNT limits the series.
  let day = rule.count ? first : (from > first ? startOfDay(from) : first);
  const spanDaysAllDay = differenceInCalendarDays(e, s);
  const durMs = e.getTime() - s.getTime();
  for (let guard = 0; day <= last && guard < 20_000; guard++, day = addDays(day, 1)) {
    if (!matches(rule, first, day)) continue;
    n++;
    if (rule.count && n > rule.count) break;
    if (day < startOfDay(from)) continue;
    let start: string, end: string;
    if (master.allDay) {
      start = toDateKey(day);
      end = toDateKey(addDays(day, spanDaysAllDay));
    } else {
      const st = new Date(day);
      st.setHours(s.getHours(), s.getMinutes(), 0, 0);
      start = toRfc3339(st);
      end = toRfc3339(new Date(st.getTime() + durMs));
    }
    out.push({
      ...master,
      id: `${master.id}_${compactKey(day)}`,
      googleId: `${master.googleId}_${compactKey(day)}`,
      recurringEventId: master.id,
      start, end,
      attendees: master.attendees.map((a) => ({ ...a })),
      reminderMinutes: [...master.reminderMinutes],
    });
  }
  return out;
}

// ---------------------------------------------------------------- backend
export function createMockBackend(): Backend {
  const data = buildDemoData(new Date());
  const accounts: Account[] = data.accounts;
  const calendars: Calendar[] = data.calendars;
  const events = new Map<string, CalendarEvent>(data.events.map((e) => [e.id, e]));
  const overrides = new Map<string, CalendarEvent>();
  const cancelledInstances = new Set<string>(data.cancelled);
  let settings: Settings = data.settings;
  let seq = 1000;

  const syncListeners = new Set<(p: SyncStatusPayload) => void>();
  const dataListeners = new Set<(p: DataChangedPayload) => void>();
  const emitSync = (a: Account) =>
    syncListeners.forEach((cb) => cb({ accountId: a.id, status: a.status, lastSyncedAt: a.lastSyncedAt, error: a.lastError }));
  const emitData = (p: Partial<DataChangedPayload>) =>
    setTimeout(() => dataListeners.forEach((cb) => cb({ accountId: null, calendars: false, events: false, accounts: false, ...p })), 0);

  // sign-in state
  let signIn: { id: number; cancelled: boolean; reauthId: string | null; cancel?: () => void } | null = null;
  let signInSeq = 0;

  const calOf = (id: string) => {
    const c = calendars.find((x) => x.id === id);
    if (!c) throw fail("notFound", "That calendar no longer exists.");
    return c;
  };
  const writable = (c: Calendar) => c.accessRole === "owner" || c.accessRole === "writer";
  const ensureWritable = (c: Calendar) => {
    if (!writable(c)) throw fail("readOnly", `“${c.name}” is read-only — you can’t add or change events on it.`, c.accountId);
  };
  const accountEmail = (accountId: string) => accounts.find((a) => a.id === accountId)?.email ?? "";

  /** Resolve any event id (single, master, instance or override). */
  function find(id: string): CalendarEvent | null {
    const ov = overrides.get(id);
    if (ov) return ov;
    const direct = events.get(id);
    if (direct) return direct;
    const m = INSTANCE_RE.exec(id);
    if (!m || cancelledInstances.has(id)) return null;
    const master = events.get(m[1]);
    if (!master) return null;
    const d = parseISO(`${m[2].slice(0, 4)}-${m[2].slice(4, 6)}-${m[2].slice(6, 8)}`);
    return expand(master, d, d, data.seriesUntil[master.id])[0] ?? null;
  }

  function buildAttendees(draft: EventDraft, selfEmail: string, prev: Attendee[] | null): Attendee[] {
    const emails = (draft.attendees ?? []).map((x) => x.trim()).filter(Boolean);
    if (!emails.length) return [];
    const self = prev?.find((a) => a.self) ?? { email: selfEmail, name: null, responseStatus: "accepted" as ResponseStatus, organizer: true, self: true, optional: false };
    const others = emails.filter((em) => em.toLowerCase() !== self.email.toLowerCase()).map((em) =>
      prev?.find((a) => a.email.toLowerCase() === em.toLowerCase()) ??
      { email: em, name: null, responseStatus: "needsAction" as ResponseStatus, organizer: false, self: false, optional: false });
    const organizer = prev?.find((a) => a.organizer && !a.self);
    return organizer && !others.includes(organizer) ? [organizer, self, ...others] : [self, ...others];
  }

  function applyDraft(base: CalendarEvent | null, id: string, draft: EventDraft): CalendarEvent {
    const c = calOf(draft.calendarId);
    const selfEmail = accountEmail(c.accountId);
    const attendees = buildAttendees(draft, selfEmail, base?.attendees ?? null);
    const meetUrl = base?.meetUrl ?? (draft.addMeet ? `https://meet.google.com/dmo-${Math.random().toString(36).slice(2, 6)}-${Math.random().toString(36).slice(2, 5)}` : null);
    return {
      id,
      calendarId: c.id,
      accountId: c.accountId,
      googleId: base?.googleId ?? `gnew${id}`,
      title: draft.title,
      description: draft.description ?? null,
      location: draft.location ?? null,
      start: draft.start,
      end: draft.end,
      allDay: draft.allDay,
      timeZone: draft.allDay ? null : (draft.timeZone ?? base?.timeZone ?? null),
      recurrence: draft.recurrence ?? base?.recurrence ?? [],
      recurringEventId: base?.recurringEventId ?? null,
      meetUrl,
      htmlLink: base?.htmlLink ?? `https://calendar.google.com/calendar/event?eid=demo-${id}`,
      attendees,
      organizerEmail: base?.organizerEmail ?? selfEmail,
      selfResponse: attendees.find((a) => a.self)?.responseStatus ?? base?.selfResponse ?? null,
      status: "confirmed",
      reminderMinutes: draft.reminderMinutes ?? (draft.allDay ? [] : [10]),
      color: base?.color ?? null,
      updated: new Date().toISOString(),
    };
  }

  /** The event as a draft (what an editor opened now would start from). */
  function draftOf(e: CalendarEvent): EventDraft {
    return {
      calendarId: e.calendarId, title: e.title, description: e.description, location: e.location,
      start: e.start, end: e.end, allDay: e.allDay, timeZone: e.timeZone, recurrence: e.recurrence,
      attendees: e.attendees.filter((a) => !a.self).map((a) => a.email),
      addMeet: e.meetUrl !== null, reminderMinutes: e.reminderMinutes,
    };
  }

  /** `current` + the fields of `draft` that differ from `base` (mirrors the real backend's PATCH body). */
  function mergeDraft(current: CalendarEvent, draft: EventDraft, base: EventDraft | null): EventDraft {
    const now = draftOf(current);
    const ref = base ?? now;
    const out: EventDraft = { ...now };
    if (draft.calendarId !== ref.calendarId) out.calendarId = draft.calendarId;
    if (draft.title.trim() !== ref.title.trim()) out.title = draft.title.trim();
    if (cleanStr(draft.description) !== cleanStr(ref.description)) out.description = cleanStr(draft.description);
    if (cleanStr(draft.location) !== cleanStr(ref.location)) out.location = cleanStr(draft.location);
    const timesChanged = draft.start !== ref.start || draft.end !== ref.end || draft.allDay !== ref.allDay ||
      cleanStr(draft.timeZone) !== cleanStr(ref.timeZone);
    if (timesChanged) {
      out.start = draft.start; out.end = draft.end; out.allDay = draft.allDay;
      out.timeZone = draft.timeZone ?? now.timeZone ?? null;
    }
    if (draft.recurrence !== undefined && !sameList(cleanRec(draft.recurrence), cleanRec(ref.recurrence)))
      out.recurrence = cleanRec(draft.recurrence);
    if (draft.attendees !== undefined) {
      const lc = (xs: string[] | undefined) => (xs ?? []).map((x) => x.trim()).filter(Boolean);
      const wanted = lc(draft.attendees);
      const refList = lc(ref.attendees);
      const has = (xs: string[], em: string) => xs.some((x) => x.toLowerCase() === em.toLowerCase());
      const added = wanted.filter((em) => !has(refList, em));
      const removed = refList.filter((em) => !has(wanted, em));
      const kept = lc(now.attendees).filter((em) => !has(removed, em));
      out.attendees = [...kept, ...added.filter((em) => !has(kept, em))];
    }
    if (draft.addMeet && !ref.addMeet) out.addMeet = true;
    if (draft.reminderMinutes !== undefined && !sameList(draft.reminderMinutes ?? [], ref.reminderMinutes ?? []))
      out.reminderMinutes = draft.reminderMinutes;
    return out;
  }

  function validateDraft(d: EventDraft) {
    const s = parseISO(d.start), e = parseISO(d.end);
    if (Number.isNaN(s.getTime()) || Number.isNaN(e.getTime())) throw fail("invalid", "The event’s start or end time is invalid.");
    if (e <= s) throw fail("invalid", "The event must end after it starts.");
  }

  const backend: Backend = {
    kind: "mock",

    async getAppStatus() {
      return { hasCredentials: true, accountCount: accounts.length, version: "0.1.0" };
    },

    async listAccounts() {
      await sleep(LATENCY);
      return clone(accounts);
    },

    async beginSignIn(loginHint) {
      await sleep(LATENCY);
      if (signIn) {
        // A previous attempt is still pending: supersede it (the real backend restarts the loopback server).
        signIn.cancelled = true;
        signIn.cancel?.();
      }
      // "Reconnect" passes the account's email as login hint: the demo then re-authorizes that account.
      const reauthId: string | null = loginHint ? (accounts.find((a) => a.email === loginHint)?.id ?? null) : null;
      signIn = { id: ++signInSeq, cancelled: false, reauthId };
      const state = Math.random().toString(36).slice(2, 12);
      const authUrl =
        "https://accounts.google.com/o/oauth2/v2/auth?client_id=calenvyx-demo.apps.googleusercontent.com" +
        "&redirect_uri=http%3A%2F%2F127.0.0.1%3A53682%2Fcallback&response_type=code" +
        "&scope=openid%20email%20profile%20https%3A%2F%2Fwww.googleapis.com%2Fauth%2Fcalendar" +
        `&code_challenge=demo-${state}&code_challenge_method=S256&access_type=offline&prompt=consent&state=${state}`;
      return { authUrl };
    },

    async awaitSignIn() {
      const current = signIn;
      if (!current) throw fail("invalid", "No sign-in in progress.");
      await new Promise<void>((resolve, reject) => {
        const t = setTimeout(resolve, SIGN_IN_DELAY);
        current.cancel = () => { clearTimeout(t); reject(fail("cancelled", "Sign-in was cancelled.")); };
        if (current.cancelled) current.cancel();
      });
      if (current.cancelled) throw fail("cancelled", "Sign-in was cancelled.");
      signIn = null;

      const reauth = accounts.find((a) => a.id === current.reauthId);
      const existingAlex = accounts.find((a) => a.id === "acc-alex");
      const target = reauth ?? existingAlex;
      if (target) {
        target.status = "active";
        target.lastError = null;
        target.lastSyncedAt = new Date().toISOString();
        emitSync(target);
        emitData({ accountId: target.id, accounts: true, calendars: true, events: true });
        return clone({ account: target, calendars: calendars.filter((c) => c.accountId === target.id), reconnected: true });
      }

      const used = new Set([...accounts.map((a) => a.color.toLowerCase()), ...calendars.map((c) => c.color.toLowerCase())]);
      const color = CALENDAR_SWATCHES.find((c) => !used.has(c.toLowerCase())) ?? CALENDAR_SWATCHES[accounts.length % CALENDAR_SWATCHES.length];
      const added = buildSignInAccount(color);
      accounts.push(added.account);
      calendars.push(...added.calendars);
      added.events.forEach((e) => events.set(e.id, e));
      emitData({ accountId: added.account.id, accounts: true, calendars: true, events: true });
      return clone({ account: added.account, calendars: added.calendars, reconnected: false });
    },

    async cancelSignIn() {
      if (signIn) {
        signIn.cancelled = true;
        signIn.cancel?.();
        signIn = null;
      }
    },

    async removeAccount(accountId) {
      await sleep(LATENCY);
      const i = accounts.findIndex((a) => a.id === accountId);
      if (i < 0) throw fail("notFound", "That account is no longer connected.", accountId);
      accounts.splice(i, 1);
      const calIds = new Set(calendars.filter((c) => c.accountId === accountId).map((c) => c.id));
      for (let j = calendars.length - 1; j >= 0; j--) if (calIds.has(calendars[j].id)) calendars.splice(j, 1);
      for (const [id, e] of events) if (e.accountId === accountId) events.delete(id);
      for (const [id, e] of overrides) if (e.accountId === accountId) overrides.delete(id);
      if (settings.defaultCalendarId && calIds.has(settings.defaultCalendarId)) settings = { ...settings, defaultCalendarId: null };
      emitData({ accountId, accounts: true, calendars: true, events: true });
    },

    async listCalendars() {
      await sleep(LATENCY);
      return clone(calendars);
    },

    async updateCalendar(calendarId, patch) {
      await sleep(LATENCY);
      const c = calOf(calendarId);
      if (patch.visible !== undefined) c.visible = patch.visible;
      if (patch.notify !== undefined) c.notify = patch.notify;
      if (patch.color !== undefined) {
        if (!/^#[0-9a-f]{6}$/i.test(patch.color)) throw fail("invalid", "That color isn’t valid.");
        c.color = patch.color.toUpperCase();
      }
      return clone(c);
    },

    async listEvents(start, end) {
      await sleep(LATENCY);
      const from = parseISO(start), to = parseISO(end);
      if (Number.isNaN(from.getTime()) || Number.isNaN(to.getTime())) throw fail("invalid", "Invalid date range.");
      const visible = new Set(calendars.filter((c) => c.visible).map((c) => c.id));
      const out: CalendarEvent[] = [];
      const overlaps = (e: CalendarEvent) => parseISO(e.start) < to && parseISO(e.end) > from;
      for (const e of events.values()) {
        if (!visible.has(e.calendarId)) continue;
        if (!e.recurrence.length) {
          if (overlaps(e)) out.push(e);
          continue;
        }
        // look back a little so multi-day instances that started earlier are included
        for (const inst of expand(e, addDays(from, -14), to, data.seriesUntil[e.id])) {
          if (cancelledInstances.has(inst.id) || overrides.has(inst.id)) continue;
          if (overlaps(inst)) out.push(inst);
        }
      }
      for (const o of overrides.values()) if (visible.has(o.calendarId) && overlaps(o)) out.push(o);
      out.sort((a, b) => parseISO(a.start).getTime() - parseISO(b.start).getTime());
      return clone(out);
    },

    async getEvent(eventId) {
      await sleep(LATENCY);
      const e = find(eventId);
      if (!e) throw fail("notFound", "That event no longer exists.");
      return clone(e);
    },

    async createEvent(draft) {
      await sleep(LATENCY);
      ensureWritable(calOf(draft.calendarId));
      validateDraft(draft);
      const id = `ev-new-${++seq}`;
      const e = applyDraft(null, id, draft);
      events.set(id, e);
      emitData({ accountId: e.accountId, events: true });
      return clone(e);
    },

    async updateEvent(eventId, draft, base) {
      await sleep(LATENCY);
      const prev = find(eventId);
      if (!prev) throw fail("notFound", "That event no longer exists.");
      ensureWritable(calOf(prev.calendarId));
      ensureWritable(calOf(draft.calendarId));
      validateDraft(draft);
      const instance = prev.recurringEventId !== null;
      if (instance && draft.calendarId !== prev.calendarId)
        throw fail("invalid", "A single occurrence of a recurring event can’t be moved to another calendar.", prev.accountId);
      // Like the real backend: only what the user changed relative to `base` (or, without one, the current
      // event) is applied on top of the event as it is now, so remote edits made meanwhile survive.
      const merged = mergeDraft(prev, draft, base ?? null);
      if (instance && !sameList(cleanRec(merged.recurrence), cleanRec(prev.recurrence)))
        throw fail("invalid", "Change the repeat rule for the whole series in Google Calendar.", prev.accountId);
      let saved: CalendarEvent;
      if (instance) {
        saved = applyDraft(prev, eventId, { ...merged, recurrence: prev.recurrence });
        overrides.set(eventId, saved);
      } else {
        saved = applyDraft(prev, eventId, merged);
        events.set(eventId, saved);
      }
      emitData({ accountId: saved.accountId, events: true });
      return clone(saved);
    },

    async deleteEvent(eventId) {
      await sleep(LATENCY);
      const prev = find(eventId);
      if (!prev) throw fail("notFound", "That event no longer exists.");
      ensureWritable(calOf(prev.calendarId));
      if (events.has(eventId)) events.delete(eventId);
      else {
        overrides.delete(eventId);
        cancelledInstances.add(eventId);
      }
      emitData({ accountId: prev.accountId, events: true });
    },

    async respondToEvent(eventId, response) {
      await sleep(LATENCY);
      const prev = find(eventId);
      if (!prev) throw fail("notFound", "That event no longer exists.");
      if (!prev.attendees.some((a) => a.self)) throw fail("invalid", "You’re not a guest of this event.", prev.accountId);
      const next: CalendarEvent = {
        ...prev,
        attendees: prev.attendees.map((a) => (a.self ? { ...a, responseStatus: response } : a)),
        selfResponse: response,
        updated: new Date().toISOString(),
      };
      if (events.has(eventId)) events.set(eventId, next);
      else overrides.set(eventId, next);
      emitData({ accountId: prev.accountId, events: true });
      return clone(next);
    },

    async syncNow(accountId) {
      const targets = accountId ? accounts.filter((a) => a.id === accountId) : accounts.filter((a) => a.status !== "needs_reauth");
      if (accountId && !targets.length) throw fail("notFound", "That account is no longer connected.", accountId);
      const blocked = targets.find((a) => a.status === "needs_reauth");
      if (blocked) {
        await sleep(LATENCY);
        throw fail("reauthRequired", `Sign-in expired for ${blocked.email}. Reconnect to keep syncing.`, blocked.id);
      }
      for (const a of targets) { a.status = "syncing"; emitSync(a); }
      await sleep(SYNC_DURATION);
      const at = new Date().toISOString();
      for (const a of targets) {
        if (!accounts.includes(a)) continue;
        a.status = "active"; a.lastSyncedAt = at; a.lastError = null;
        emitSync(a);
      }
    },

    async getSettings() {
      return clone(settings);
    },

    async updateSettings(next) {
      await sleep(LATENCY);
      if (![1, 5, 15, 30, 60].includes(next.syncIntervalMinutes)) throw fail("invalid", "Unsupported sync interval.");
      if (next.defaultCalendarId) {
        const c = calendars.find((x) => x.id === next.defaultCalendarId);
        if (!c || !writable(c)) throw fail("invalid", "The default calendar must be one you can edit.");
      }
      // Mirrors update_settings in src-tauri/src/commands.rs: palette ids must be slugs, else the default.
      const paletteId = (id: unknown) => (typeof id === "string" && /^[a-z0-9-]{1,40}$/.test(id) ? id : "calenvyx");
      settings = { ...next, lightPalette: paletteId(next.lightPalette), darkPalette: paletteId(next.darkPalette) };
      return clone(settings);
    },

    async openUrl(url) {
      window.open(url, "_blank", "noopener,noreferrer");
    },

    async onSyncStatus(cb) {
      syncListeners.add(cb);
      return () => { syncListeners.delete(cb); };
    },

    async onDataChanged(cb) {
      dataListeners.add(cb);
      return () => { dataListeners.delete(cb); };
    },
  };
  return backend;
}
