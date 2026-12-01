//! Data shapes shared between Rust and the frontend (mirrored in src/lib/types.ts).
//! All structs serialize as camelCase. Ids are opaque strings to the frontend.
//!
//! Id scheme (owned by db.rs):
//!   Account.id   = uuid v4
//!   Calendar.id  = uuid v4 (Calendar.google_id holds Google's calendarId)
//!   Event.id     = "<calendar uuid>:<google event id>"   (google_id holds Google's event id)
//!
//! Time encoding:
//!   all_day == false → start/end are RFC3339 with offset, e.g. "2026-12-01T14:00:00-08:00"
//!   all_day == true  → start/end are "YYYY-MM-DD", end EXCLUSIVE (same as Google)
use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum AccountStatus {
    Active,
    Syncing,
    NeedsReauth,
    Error,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Account {
    pub id: String,
    pub email: String,
    pub name: Option<String>,
    pub picture_url: Option<String>,
    /// Avatar chip color (hex), assigned at connect time from a palette.
    pub color: String,
    pub status: AccountStatus,
    pub last_synced_at: Option<DateTime<Utc>>,
    pub connected_at: DateTime<Utc>,
    /// Google Workspace domain ("hd" claim), None for consumer gmail.
    pub hosted_domain: Option<String>,
    pub last_error: Option<String>,
    pub granted_scopes: Vec<String>,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum AccessRole {
    Owner,
    Writer,
    Reader,
    FreeBusyReader,
}

impl AccessRole {
    pub fn can_write(self) -> bool {
        matches!(self, AccessRole::Owner | AccessRole::Writer)
    }
    pub fn from_google(s: &str) -> Self {
        match s {
            "owner" => AccessRole::Owner,
            "writer" => AccessRole::Writer,
            "freeBusyReader" => AccessRole::FreeBusyReader,
            _ => AccessRole::Reader,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Calendar {
    pub id: String,
    pub account_id: String,
    pub google_id: String,
    pub name: String,
    pub description: Option<String>,
    /// Effective color (user override if set, else Google's backgroundColor), hex "#RRGGBB".
    pub color: String,
    pub access_role: AccessRole,
    pub visible: bool,
    pub notify: bool,
    pub primary: bool,
    pub time_zone: Option<String>,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum ResponseStatus {
    NeedsAction,
    Declined,
    Tentative,
    Accepted,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum EventStatus {
    Confirmed,
    Tentative,
    Cancelled,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Attendee {
    pub email: String,
    pub name: Option<String>,
    pub response_status: ResponseStatus,
    pub organizer: bool,
    #[serde(rename = "self")]
    pub is_self: bool,
    pub optional: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CalendarEvent {
    pub id: String,
    pub calendar_id: String,
    pub account_id: String,
    pub google_id: String,
    pub title: String,
    pub description: Option<String>,
    pub location: Option<String>,
    pub start: String,
    pub end: String,
    pub all_day: bool,
    pub time_zone: Option<String>,
    /// RRULE/EXDATE lines of the series (filled for instances when known, else empty).
    pub recurrence: Vec<String>,
    pub recurring_event_id: Option<String>,
    /// Google Meet / conference join URL, if any.
    pub meet_url: Option<String>,
    pub html_link: Option<String>,
    pub attendees: Vec<Attendee>,
    pub organizer_email: Option<String>,
    pub self_response: Option<ResponseStatus>,
    pub status: EventStatus,
    pub reminder_minutes: Vec<u32>,
    /// Per-event color override (hex) from Google's colorId, if any.
    pub color: Option<String>,
    pub updated: Option<DateTime<Utc>>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EventDraft {
    pub calendar_id: String,
    pub title: String,
    #[serde(default)]
    pub description: Option<String>,
    #[serde(default)]
    pub location: Option<String>,
    pub start: String,
    pub end: String,
    pub all_day: bool,
    #[serde(default)]
    pub time_zone: Option<String>,
    #[serde(default)]
    pub recurrence: Vec<String>,
    /// Guest emails.
    #[serde(default)]
    pub attendees: Vec<String>,
    /// Ask Google to create a Meet link (conferenceDataVersion=1, hangoutsMeet).
    #[serde(default)]
    pub add_meet: bool,
    /// None = use calendar default reminders.
    #[serde(default)]
    pub reminder_minutes: Option<Vec<u32>>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CalendarPatch {
    pub visible: Option<bool>,
    pub color: Option<String>,
    pub notify: Option<bool>,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum Theme {
    System,
    Light,
    Dark,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Settings {
    pub sync_interval_minutes: u32,
    pub theme: Theme,
    /// 0 = Sunday, 1 = Monday
    pub week_starts_on: u8,
    pub default_calendar_id: Option<String>,
    pub push_updates: bool,
    /// Color palette id used while the light theme is showing (see src/lib/palettes).
    #[serde(default = "default_palette")]
    pub light_palette: String,
    /// Color palette id used while the dark theme is showing.
    #[serde(default = "default_palette")]
    pub dark_palette: String,
}

pub const DEFAULT_PALETTE: &str = "calenvyx";

fn default_palette() -> String {
    DEFAULT_PALETTE.to_owned()
}

/// Palette ids are short slugs (`a-z`, `0-9`, `-`); anything else falls back to the default.
pub fn sanitize_palette_id(id: &str) -> String {
    let ok = !id.is_empty()
        && id.len() <= 40
        && id.bytes().all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-');
    if ok { id.to_owned() } else { default_palette() }
}

impl Default for Settings {
    fn default() -> Self {
        Settings {
            sync_interval_minutes: 5,
            theme: Theme::System,
            week_starts_on: 0,
            default_calendar_id: None,
            push_updates: false,
            light_palette: default_palette(),
            dark_palette: default_palette(),
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AppStatus {
    pub has_credentials: bool,
    pub account_count: usize,
    pub version: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SignInStarted {
    pub auth_url: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SignInResult {
    pub account: Account,
    pub calendars: Vec<Calendar>,
    /// true when this Google account was already connected (re-auth / reconnect).
    pub reconnected: bool,
}

/// Payload of the `calenvyx://sync-status` event.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SyncStatusPayload {
    pub account_id: String,
    pub status: AccountStatus,
    pub last_synced_at: Option<DateTime<Utc>>,
    pub error: Option<String>,
}

/// Payload of the `calenvyx://data-changed` event (frontend refetches what it shows).
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DataChangedPayload {
    pub account_id: Option<String>,
    pub calendars: bool,
    pub events: bool,
    pub accounts: bool,
}

pub const EVENT_SYNC_STATUS: &str = "calenvyx://sync-status";
pub const EVENT_DATA_CHANGED: &str = "calenvyx://data-changed";
