// Mirrors src-tauri/src/models.rs (serde camelCase). Keep in sync.
//
// Ids are opaque. Time encoding:
//   allDay === false → start/end are RFC3339 with offset ("2026-12-01T14:00:00-08:00")
//   allDay === true  → start/end are "YYYY-MM-DD", end EXCLUSIVE (Google semantics)

export type AccountStatus = "active" | "syncing" | "needs_reauth" | "error";

export interface Account {
  id: string;
  email: string;
  name: string | null;
  pictureUrl: string | null;
  color: string;
  status: AccountStatus;
  lastSyncedAt: string | null;
  connectedAt: string;
  hostedDomain: string | null;
  lastError: string | null;
  grantedScopes: string[];
}

export type AccessRole = "owner" | "writer" | "reader" | "freeBusyReader";

export interface Calendar {
  id: string;
  accountId: string;
  googleId: string;
  name: string;
  description: string | null;
  color: string;
  accessRole: AccessRole;
  visible: boolean;
  notify: boolean;
  primary: boolean;
  timeZone: string | null;
}

export type ResponseStatus = "needsAction" | "declined" | "tentative" | "accepted";
export type EventStatus = "confirmed" | "tentative" | "cancelled";

export interface Attendee {
  email: string;
  name: string | null;
  responseStatus: ResponseStatus;
  organizer: boolean;
  self: boolean;
  optional: boolean;
}

export interface CalendarEvent {
  id: string;
  calendarId: string;
  accountId: string;
  googleId: string;
  title: string;
  description: string | null;
  location: string | null;
  start: string;
  end: string;
  allDay: boolean;
  timeZone: string | null;
  recurrence: string[];
  recurringEventId: string | null;
  meetUrl: string | null;
  htmlLink: string | null;
  attendees: Attendee[];
  organizerEmail: string | null;
  selfResponse: ResponseStatus | null;
  status: EventStatus;
  reminderMinutes: number[];
  color: string | null;
  updated: string | null;
}

export interface EventDraft {
  calendarId: string;
  title: string;
  description?: string | null;
  location?: string | null;
  start: string;
  end: string;
  allDay: boolean;
  timeZone?: string | null;
  recurrence?: string[];
  attendees?: string[];
  addMeet?: boolean;
  reminderMinutes?: number[] | null;
}

export interface CalendarPatch {
  visible?: boolean;
  color?: string;
  notify?: boolean;
}

export type Theme = "system" | "light" | "dark";

export interface Settings {
  syncIntervalMinutes: number;
  theme: Theme;
  weekStartsOn: 0 | 1;
  defaultCalendarId: string | null;
  pushUpdates: boolean;
  /** Palette id (src/lib/palettes) used while the light theme shows. */
  lightPalette: string;
  /** Palette id used while the dark theme shows. */
  darkPalette: string;
}

export interface AppStatus {
  hasCredentials: boolean;
  accountCount: number;
  version: string;
}

export interface SignInStarted {
  authUrl: string;
}

export interface SignInResult {
  account: Account;
  calendars: Calendar[];
  reconnected: boolean;
}

export interface SyncStatusPayload {
  accountId: string;
  status: AccountStatus;
  lastSyncedAt: string | null;
  error: string | null;
}

export interface DataChangedPayload {
  accountId: string | null;
  calendars: boolean;
  events: boolean;
  accounts: boolean;
}

export type AppErrorKind =
  | "missingCredentials"
  | "cancelled"
  | "timeout"
  | "signInInProgress"
  | "reauthRequired"
  | "notFound"
  | "readOnly"
  | "google"
  | "network"
  | "storage"
  | "keychain"
  | "oauth"
  | "invalid"
  | "other";

export interface AppError {
  kind: AppErrorKind;
  message: string;
  accountId: string | null;
}

export type ViewMode = "day" | "week" | "month" | "year";
