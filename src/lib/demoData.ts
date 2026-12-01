// OWNER: onboarding agent. Demo data for the in-memory mock backend.
//
// Everything is generated relative to the CURRENT week (Sunday start). The design week is
// Sun Nov 29 – Sat Dec 5 2026 with today = Tue Dec 1, so with today = 2026-12-01 this reproduces the
// designs exactly; any other day it shows the same pattern around "now".
// Day offsets below are days from the Sunday that starts the current week (0 = Sun, 2 = Tue = "today"
// in the design, 22 = Mon three weeks later, …).
import { addDays, startOfWeek, subDays, subMinutes } from "date-fns";
import { toDateKey, toRfc3339 } from "./dates";
import type { Account, Attendee, Calendar, CalendarEvent, ResponseStatus, Settings } from "./types";

export const DEMO_SCOPES = [
  "openid",
  "https://www.googleapis.com/auth/userinfo.email",
  "https://www.googleapis.com/auth/userinfo.profile",
  "https://www.googleapis.com/auth/calendar",
];

const ME = "Sam Rivera";

export interface DemoData {
  accounts: Account[];
  calendars: Calendar[];
  /** Single events + recurring masters (masters have a non-empty `recurrence`). */
  events: CalendarEvent[];
  /** Instance ids ("<masterId>_<yyyyMMdd>") that are cancelled (exceptions). */
  cancelled: string[];
  /** Demo series are open-ended RRULEs (like the design shows) but only generated ±10 weeks: last day per master. */
  seriesUntil: Record<string, string>;
  settings: Settings;
}

const WD = ["SU", "MO", "TU", "WE", "TH", "FR", "SA"];
const compactKey = (d: Date) => toDateKey(d).replace(/-/g, "");

function cal(p: Partial<Calendar> & Pick<Calendar, "id" | "accountId" | "name" | "color" | "accessRole">): Calendar {
  return {
    googleId: p.id.replace(/^cal-/, "") + "@group.calendar.google.com",
    description: null, visible: true, notify: true, primary: false, timeZone: null, ...p,
  };
}

function person(email: string, name: string | null, responseStatus: ResponseStatus, extra: Partial<Attendee> = {}): Attendee {
  return { email, name, responseStatus, organizer: false, self: false, optional: false, ...extra };
}

interface Spec {
  cal: string;
  title: string;
  /** day offset from the week's Sunday */
  day: number;
  /** fractional hours (10.5 = 10:30) — omit for all-day */
  s?: number;
  e?: number;
  /** all-day span in days (default 1) */
  days?: number;
  loc?: string;
  desc?: string;
  /** recurrence: weekly every `every` weeks on the spec's weekday, ±10 weeks around this week */
  weekly?: number;
  /** BYDAY override for weekly rules (e.g. standup Mon–Fri) */
  byday?: number[];
  yearly?: boolean;
  /** day offsets of cancelled occurrences */
  skip?: (d: number) => boolean;
  attendees?: Attendee[];
  meet?: string;
  reminders?: number[];
  self?: ResponseStatus;
  organizer?: string;
}

export function buildDemoData(now: Date = new Date()): DemoData {
  const W = startOfWeek(now, { weekStartsOn: 0 });
  const at = (day: number, h: number) => {
    const d = addDays(W, day);
    const hh = Math.floor(h);
    d.setHours(hh, Math.round((h - hh) * 60), 0, 0);
    return d;
  };
  const iso = (d: Date) => d.toISOString();
  const tz = Intl.DateTimeFormat().resolvedOptions().timeZone;

  const accounts: Account[] = [
    {
      id: "acc-northwind", email: "sam@northwind.co", name: ME, pictureUrl: null, color: "#3B6FE0",
      status: "active", lastSyncedAt: iso(subMinutes(now, 2)), connectedAt: iso(subDays(now, 262)),
      hostedDomain: "northwind.co", lastError: null, grantedScopes: DEMO_SCOPES,
    },
    {
      id: "acc-gmail", email: "sam.rivera@gmail.com", name: ME, pictureUrl: null, color: "#E39B0E",
      status: "active", lastSyncedAt: iso(subMinutes(now, 3)), connectedAt: iso(subDays(now, 241)),
      hostedDomain: null, lastError: null, grantedScopes: DEMO_SCOPES,
    },
    {
      id: "acc-studio", email: "sam@studio.dev", name: ME, pictureUrl: null, color: "#EF6A2E",
      status: "needs_reauth", lastSyncedAt: iso(subDays(now, 3)), connectedAt: iso(subDays(now, 120)),
      hostedDomain: "studio.dev", lastError: "Google revoked access for sam@studio.dev (invalid_grant). Sign in again to resume syncing.",
      grantedScopes: DEMO_SCOPES,
    },
  ];

  const calendars: Calendar[] = [
    cal({ id: "cal-northwind", accountId: "acc-northwind", googleId: "sam@northwind.co", name: "Northwind", color: "#3B6FE0", accessRole: "owner", primary: true, timeZone: tz }),
    cal({ id: "cal-team", accountId: "acc-northwind", name: "Team standups", color: "#7C4DEB", accessRole: "writer", description: "Engineering rituals" }),
    cal({ id: "cal-holidays", accountId: "acc-northwind", googleId: "en.usa#holiday@group.v.calendar.google.com", name: "US Holidays", color: "#22A04B", accessRole: "reader", visible: false, notify: false }),
    cal({ id: "cal-personal", accountId: "acc-gmail", googleId: "sam.rivera@gmail.com", name: "Personal", color: "#E39B0E", accessRole: "owner", primary: true, timeZone: tz }),
    cal({ id: "cal-family", accountId: "acc-gmail", name: "Family", color: "#E5486B", accessRole: "owner" }),
    cal({ id: "cal-fitness", accountId: "acc-gmail", name: "Fitness", color: "#14A38B", accessRole: "owner", notify: false }),
    cal({ id: "cal-birthdays", accountId: "acc-gmail", googleId: "addressbook#contacts@group.v.calendar.google.com", name: "Contacts’ birthdays", color: "#6B7168", accessRole: "reader", visible: false, notify: false }),
    cal({ id: "cal-studio", accountId: "acc-studio", googleId: "sam@studio.dev", name: "Studio", color: "#EF6A2E", accessRole: "owner", primary: true, timeZone: tz }),
  ];
  const calById = new Map(calendars.map((c) => [c.id, c]));
  const accById = new Map(accounts.map((a) => [a.id, a]));

  const events: CalendarEvent[] = [];
  const cancelled: string[] = [];
  const seriesUntil: Record<string, string> = {};
  let seq = 0;

  const BREAK = (d: number) => d >= 22 && d <= 33; // winter break (Mon wk+3 … Fri wk+4)
  const RANGE_START = -70 + 0; // Sunday 10 weeks back
  const RANGE_END = 7 * 11 - 1; // Saturday 10 weeks ahead

  function add(sp: Spec) {
    const c = calById.get(sp.cal)!;
    const acc = accById.get(c.accountId)!;
    const allDay = sp.s === undefined;
    const id = `ev-${++seq}`;
    let firstDay = sp.day;
    let recurrence: string[] = [];
    if (sp.weekly) {
      const wd = sp.byday ? sp.byday[0] : ((sp.day % 7) + 7) % 7;
      // first occurrence on/after RANGE_START that keeps the series aligned with `sp.day`
      firstDay = sp.day - Math.floor((sp.day - RANGE_START) / (7 * sp.weekly)) * 7 * sp.weekly;
      if (sp.byday) firstDay = firstDay - (((firstDay % 7) + 7) % 7) + wd;
      seriesUntil[id] = toDateKey(addDays(W, RANGE_END));
      const byday = (sp.byday ?? [wd]).map((x) => WD[x]).join(",");
      recurrence = [`RRULE:FREQ=WEEKLY${sp.weekly > 1 ? `;INTERVAL=${sp.weekly}` : ""};BYDAY=${byday}`];
      if (sp.skip) {
        for (let d = firstDay; d <= RANGE_END; d++) {
          if (sp.skip(d)) cancelled.push(`${id}_${compactKey(addDays(W, d))}`);
        }
      }
    } else if (sp.yearly) {
      recurrence = ["RRULE:FREQ=YEARLY"];
    }
    const start = allDay ? toDateKey(addDays(W, firstDay)) : toRfc3339(at(firstDay, sp.s!));
    const end = allDay ? toDateKey(addDays(W, firstDay + (sp.days ?? 1))) : toRfc3339(at(firstDay, sp.e!));
    const selfEmail = acc.email;
    const attendees = sp.attendees ?? [];
    const self = attendees.find((a) => a.self);
    events.push({
      id, calendarId: c.id, accountId: acc.id, googleId: `g${seq}demo${compactKey(W)}`,
      title: sp.title, description: sp.desc ?? null, location: sp.loc ?? null,
      start, end, allDay, timeZone: allDay ? null : tz,
      recurrence, recurringEventId: null,
      meetUrl: sp.meet ?? null,
      htmlLink: `https://calendar.google.com/calendar/event?eid=demo${seq}`,
      attendees,
      organizerEmail: sp.organizer ?? attendees.find((a) => a.organizer)?.email ?? selfEmail,
      selfResponse: self ? self.responseStatus : (sp.self ?? null),
      status: "confirmed",
      reminderMinutes: sp.reminders ?? (allDay ? [] : c.accessRole === "reader" ? [] : [10]),
      color: null,
      updated: iso(subDays(now, 6)),
    });
  }

  const nw = (name: string, rs: ResponseStatus, extra: Partial<Attendee> = {}) =>
    person(`${name.split(" ")[0].toLowerCase()}@northwind.co`, name, rs, extra);
  const samNw = (rs: ResponseStatus = "accepted", organizer = false) =>
    person("sam@northwind.co", ME, rs, { self: true, organizer });

  // ---------------- recurring patterns (±10 weeks) ----------------
  add({
    cal: "cal-team", title: "Daily standup", day: 1, s: 9, e: 9.5, weekly: 1, byday: [1, 2, 3, 4, 5],
    skip: BREAK, meet: "https://meet.google.com/qfa-hwdn-xbe", loc: "Zoom room · #eng",
    desc: "15 minutes. Yesterday, today, blockers.",
    attendees: [nw("Jordan Lee", "accepted", { organizer: true }), samNw(), nw("Priya Shah", "accepted"), nw("Marco Díaz", "accepted"), nw("Lena Okafor", "accepted")],
    reminders: [5],
  });
  add({
    cal: "cal-northwind", title: "1:1 with Jordan", day: 2, s: 12.5, e: 13.5, weekly: 1, skip: BREAK, loc: "Room 3",
    attendees: [nw("Jordan Lee", "accepted", { organizer: true }), samNw()],
    desc: "Weekly 1:1. Running notes in the shared doc.",
  });
  add({
    cal: "cal-team", title: "Sprint planning", day: 2, s: 14, e: 15, weekly: 2, skip: BREAK,
    loc: "Room 2 · Northwind HQ", meet: "https://meet.google.com/xvk-pqrs-tuv", reminders: [10],
    desc: "Plan sprint 50 scope. Bring estimates for the calendar sync work and the OAuth refresh-token edge cases.",
    attendees: [
      nw("Jordan Lee", "accepted", { organizer: true }),
      samNw("accepted"),
      nw("Priya Shah", "accepted"),
      nw("Marco Díaz", "tentative"),
      nw("Lena Okafor", "needsAction"),
      nw("Theo Nakamura", "accepted", { optional: true }),
    ],
  });
  add({ cal: "cal-northwind", title: "Weekly planning", day: 1, s: 10, e: 11, weekly: 1, skip: (d) => BREAK(d) || d === 1, loc: "Room 2 · Northwind HQ" });
  add({ cal: "cal-northwind", title: "Acme client sync", day: 1, s: 15, e: 16.5, weekly: 1, skip: (d) => BREAK(d) || d === 1, loc: "Zoom" });
  add({ cal: "cal-team", title: "Demo day", day: 5, s: 11, e: 12, weekly: 2, skip: BREAK, loc: "Town hall", meet: "https://meet.google.com/dmo-dayx-fri" });
  add({
    cal: "cal-studio", title: "Design critique", day: 2, s: 11, e: 12, weekly: 1, skip: BREAK, loc: "Studio · Figma",
    attendees: [person("sam@studio.dev", ME, "accepted", { self: true, organizer: true }), person("ines@studio.dev", "Inés Romero", "accepted"), person("kai@studio.dev", "Kai Bennett", "tentative")],
  });
  add({ cal: "cal-fitness", title: "Leg day", day: 2, s: 18, e: 19, weekly: 1, loc: "Equinox" });
  add({ cal: "cal-fitness", title: "Long run", day: 0, s: 17, e: 18, weekly: 1, skip: (d) => d === 28, loc: "Embarcadero" });
  add({ cal: "cal-fitness", title: "Yoga", day: 6, s: 14, e: 15, weekly: 1, loc: "Mission Yoga" });
  add({ cal: "cal-family", title: "Family dinner", day: 4, s: 19, e: 20, weekly: 1, skip: (d) => d === 25 || d === 32, loc: "Mom & Dad’s" });
  add({ cal: "cal-family", title: "Farmers market", day: 6, s: 9, e: 10.5, weekly: 1, loc: "Ferry Building" });

  // ---------------- the design week (Sun 0 … Sat 6) ----------------
  add({ cal: "cal-personal", title: "Maya’s birthday", day: 0 });
  add({ cal: "cal-personal", title: "Brunch with Maya", day: 0, s: 10, e: 11.5, loc: "Tartine, Mission" });
  add({
    cal: "cal-northwind", title: "Q4 roadmap review", day: 1, s: 10, e: 11, loc: "Boardroom · Northwind HQ", meet: "https://meet.google.com/rdm-qfour-rvw",
    desc: "Final pass on Q4 priorities before the board deck goes out.",
    attendees: [samNw("accepted", true), nw("Jordan Lee", "accepted"), nw("Priya Shah", "accepted"), nw("Ava Chen", "declined")],
  });
  add({ cal: "cal-family", title: "Lunch with Dad", day: 1, s: 13, e: 14, loc: "Zuni Café" });
  add({
    cal: "cal-northwind", title: "Client sync — Acme", day: 1, s: 15, e: 16.5, loc: "Zoom",
    attendees: [samNw("accepted", true), person("dana@acme.com", "Dana Whitfield", "accepted"), person("raj@acme.com", "Raj Patel", "needsAction")],
  });
  add({ cal: "cal-personal", title: "Dentist", day: 2, s: 14.5, e: 15.5, loc: "450 Sutter St", reminders: [60] });
  add({
    cal: "cal-studio", title: "Workshop: Calendar API", day: 3, s: 10.5, e: 12, loc: "Room 4B",
    desc: "Hands-on session: incremental sync tokens, push channels and recurring-event exceptions.",
    attendees: [person("sam@studio.dev", ME, "accepted", { self: true, organizer: true }), person("ines@studio.dev", "Inés Romero", "accepted")],
  });
  add({
    cal: "cal-northwind", title: "Interview — Sr. Engineer", day: 3, s: 16, e: 17, loc: "Room 5",
    meet: "https://meet.google.com/int-srng-wed",
    attendees: [person("recruiting@northwind.co", "Northwind Recruiting", "accepted", { organizer: true }), samNw("needsAction"), nw("Priya Shah", "accepted")],
  });
  add({ cal: "cal-studio", title: "RustConf 2026 · Portland", day: 4, days: 2, loc: "Oregon Convention Center" });
  add({ cal: "cal-northwind", title: "Offsite planning", day: 4, s: 13, e: 15, loc: "HQ · 3rd floor" });
  add({ cal: "cal-northwind", title: "Team happy hour", day: 5, s: 16, e: 17, loc: "The Saloon" });

  // ---------------- following weeks (month-view design) ----------------
  add({ cal: "cal-studio", title: "Portfolio review", day: 10, s: 13, e: 14 });
  add({ cal: "cal-personal", title: "Haircut", day: 10, s: 17.5, e: 18.25, loc: "Barber & Co" });
  add({ cal: "cal-northwind", title: "Board prep", day: 11, s: 15, e: 16 });
  add({ cal: "cal-team", title: "Release v2.4", day: 12, s: 14, e: 15 });
  add({ cal: "cal-family", title: "Holiday market", day: 13, s: 19.5, e: 21.5, loc: "Union Square" });
  add({ cal: "cal-northwind", title: "Team offsite · Sonoma", day: 16, days: 3, loc: "Sonoma, CA" });
  add({ cal: "cal-northwind", title: "Holiday party", day: 19, s: 18, e: 21, loc: "Northwind HQ" });
  add({ cal: "cal-personal", title: "Gift shopping", day: 20, s: 11, e: 13 });
  add({ cal: "cal-family", title: "Cookie swap", day: 21, s: 12, e: 14 });
  add({ cal: "cal-personal", title: "Winter break", day: 22, days: 11 });
  add({ cal: "cal-personal", title: "Flight to Denver", day: 22, s: 8.25, e: 10.75, loc: "SFO → DEN · UA 1147" });
  add({ cal: "cal-personal", title: "Rental car pickup", day: 22, s: 12, e: 12.5, loc: "DEN Airport" });
  add({ cal: "cal-fitness", title: "Ski lesson", day: 23, s: 10, e: 12, loc: "Winter Park" });
  add({ cal: "cal-family", title: "Family brunch", day: 24, s: 11, e: 12.5 });
  add({ cal: "cal-family", title: "Dinner w/ Mom", day: 24, s: 17, e: 19 });
  add({ cal: "cal-family", title: "Christmas Eve dinner", day: 25, s: 18, e: 20 });
  add({ cal: "cal-family", title: "Gift exchange", day: 26, s: 10, e: 11 });
  add({ cal: "cal-personal", title: "Flight home", day: 28, s: 15, e: 18, loc: "DEN → SFO · UA 2290" });
  add({ cal: "cal-personal", title: "Dentist follow-up", day: 31, s: 10, e: 10.5, loc: "450 Sutter St" });
  add({ cal: "cal-family", title: "NYE party", day: 32, s: 20, e: 23.5 });
  add({ cal: "cal-northwind", title: "Q1 kickoff", day: 36, s: 13, e: 14.5, loc: "Town hall" });
  add({ cal: "cal-northwind", title: "Design interview", day: 38, s: 16, e: 17 });
  // a few earlier ones so going back doesn't look empty
  add({ cal: "cal-northwind", title: "Quarterly review", day: -6, s: 13, e: 15 });
  add({ cal: "cal-family", title: "Thanksgiving dinner", day: -3, s: 16, e: 20, loc: "Mom & Dad’s" });
  add({ cal: "cal-personal", title: "Car service", day: -9, s: 8.5, e: 9.5 });

  // ---------------- holidays (US Holidays, reader, hidden) — real dates ----------------
  const hol = (d: Date, title: string) => {
    const day = Math.round((d.getTime() - W.getTime()) / 86_400_000);
    add({ cal: "cal-holidays", title, day });
  };
  for (const y of [now.getFullYear() - 1, now.getFullYear(), now.getFullYear() + 1]) {
    hol(new Date(y, 0, 1), "New Year’s Day");
    hol(new Date(y, 6, 4), "Independence Day");
    const nov1 = new Date(y, 10, 1);
    hol(new Date(y, 10, 1 + ((4 - nov1.getDay() + 7) % 7) + 21), "Thanksgiving Day");
    hol(new Date(y, 11, 24), "Christmas Eve");
    hol(new Date(y, 11, 25), "Christmas Day");
    hol(new Date(y, 11, 31), "New Year’s Eve");
  }

  // ---------------- contacts' birthdays (reader, hidden) ----------------
  add({ cal: "cal-birthdays", title: "Jordan Lee’s birthday", day: 9, yearly: true });
  add({ cal: "cal-birthdays", title: "Priya Shah’s birthday", day: 27, yearly: true });
  add({ cal: "cal-birthdays", title: "Marco Díaz’s birthday", day: -12, yearly: true });

  const settings: Settings = { syncIntervalMinutes: 5, theme: "system", weekStartsOn: 0, defaultCalendarId: "cal-northwind", pushUpdates: false, lightPalette: "calenvyx", darkPalette: "calenvyx" };
  return { accounts, calendars, events, cancelled, seriesUntil, settings };
}

/** The account the demo "Sign in with Google" flow adds. */
export function buildSignInAccount(color: string, now: Date = new Date()): { account: Account; calendars: Calendar[]; events: CalendarEvent[] } {
  const tz = Intl.DateTimeFormat().resolvedOptions().timeZone;
  const accountId = "acc-alex";
  const account: Account = {
    id: accountId, email: "alex.morgan@gmail.com", name: "Alex Morgan", pictureUrl: null, color,
    status: "active", lastSyncedAt: now.toISOString(), connectedAt: now.toISOString(),
    hostedDomain: null, lastError: null, grantedScopes: DEMO_SCOPES,
  };
  const calendars: Calendar[] = [
    cal({ id: "cal-alex", accountId, googleId: "alex.morgan@gmail.com", name: "Alex Morgan", color, accessRole: "owner", primary: true, timeZone: tz }),
    cal({ id: "cal-alex-book", accountId, name: "Book club", color: "#D946EF", accessRole: "owner" }),
    cal({ id: "cal-alex-trips", accountId, name: "Trips", color: "#14A38B", accessRole: "writer" }),
    cal({ id: "cal-alex-holidays", accountId, googleId: "en.usa#holiday@group.v.calendar.google.com", name: "Holidays in United States", color: "#22A04B", accessRole: "reader", visible: false, notify: false }),
  ];
  const W = startOfWeek(now, { weekStartsOn: 0 });
  const mk = (id: string, calendarId: string, title: string, day: number, s: number, e: number, loc: string | null): CalendarEvent => {
    const a = addDays(W, day); a.setHours(Math.floor(s), Math.round((s % 1) * 60), 0, 0);
    const b = addDays(W, day); b.setHours(Math.floor(e), Math.round((e % 1) * 60), 0, 0);
    return {
      id, calendarId, accountId, googleId: id, title, description: null, location: loc,
      start: toRfc3339(a), end: toRfc3339(b), allDay: false, timeZone: tz, recurrence: [], recurringEventId: null,
      meetUrl: null, htmlLink: null, attendees: [], organizerEmail: account.email, selfResponse: null,
      status: "confirmed", reminderMinutes: [10], color: null, updated: now.toISOString(),
    };
  };
  const events = [
    mk("ev-alex-1", "cal-alex", "Coffee with Sam", 3, 8, 8.75, "Sightglass"),
    mk("ev-alex-2", "cal-alex-book", "Book club: Piranesi", 4, 18.5, 20, "Green Apple Books"),
    mk("ev-alex-3", "cal-alex-trips", "Pack for Tahoe", 6, 17, 18, null),
  ];
  return { account, calendars, events };
}
