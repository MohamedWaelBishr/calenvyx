//! SQLite cache (rusqlite, bundled). OWNER: data/sync agent.
//!
//! Tables: accounts, calendars, events, series (recurrence of recurring masters), sync_state (per calendar
//! window + last full/incremental sync), settings (k/v JSON), fired_reminders (reminder notifications
//! already shown, so a restart doesn't show them again).
//!
//! The connection lives behind a `std::sync::Mutex`; every method takes the lock for the duration of one
//! synchronous unit of work only, so callers must never (and cannot) hold it across an `.await`.
//!
//! Range columns (`events.start_ts` / `events.end_ts`) are unix seconds. Timed events use their absolute
//! instant; all-day dates ("YYYY-MM-DD", end exclusive) map to local midnight (chrono::Local).
use crate::error::{AppError, AppResult};
use crate::models::*;
use chrono::{
    DateTime, Duration, Local, LocalResult, NaiveDate, NaiveDateTime, NaiveTime, TimeZone, Utc,
};
use rusqlite::{params, Connection, OptionalExtension, Row};
use serde::{de::DeserializeOwned, Serialize};
use std::collections::HashSet;
use std::path::Path;
use std::sync::{Mutex, MutexGuard};

/// Ordered list of schema migrations; `PRAGMA user_version` = number of applied entries.
const MIGRATIONS: &[&str] = &[
    r#"
CREATE TABLE accounts (
    id              TEXT PRIMARY KEY,
    google_sub      TEXT NOT NULL UNIQUE,
    email           TEXT NOT NULL,
    name            TEXT,
    picture_url     TEXT,
    color           TEXT NOT NULL,
    status          TEXT NOT NULL DEFAULT 'active',
    last_synced_at  TEXT,
    connected_at    TEXT NOT NULL,
    hosted_domain   TEXT,
    last_error      TEXT,
    granted_scopes  TEXT NOT NULL DEFAULT '[]'
);

CREATE TABLE calendars (
    id                 TEXT PRIMARY KEY,
    account_id         TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
    google_id          TEXT NOT NULL,
    name               TEXT NOT NULL,
    description        TEXT,
    google_color       TEXT NOT NULL,
    color_override     TEXT,
    access_role        TEXT NOT NULL,
    visible            INTEGER NOT NULL DEFAULT 0,
    notify             INTEGER NOT NULL DEFAULT 1,
    is_primary         INTEGER NOT NULL DEFAULT 0,
    time_zone          TEXT,
    default_reminders  TEXT NOT NULL DEFAULT '[]',
    UNIQUE(account_id, google_id)
);
CREATE INDEX calendars_account ON calendars(account_id);

CREATE TABLE events (
    id                  TEXT PRIMARY KEY,
    calendar_id         TEXT NOT NULL REFERENCES calendars(id) ON DELETE CASCADE,
    account_id          TEXT NOT NULL,
    google_id           TEXT NOT NULL,
    recurring_event_id  TEXT,
    status              TEXT NOT NULL,
    start_ts            INTEGER NOT NULL,
    end_ts              INTEGER NOT NULL,
    updated             TEXT,
    data                TEXT NOT NULL
);
CREATE INDEX events_range ON events(calendar_id, start_ts, end_ts);
CREATE INDEX events_series ON events(calendar_id, recurring_event_id);

CREATE TABLE series (
    calendar_id  TEXT NOT NULL REFERENCES calendars(id) ON DELETE CASCADE,
    google_id    TEXT NOT NULL,
    recurrence   TEXT NOT NULL,
    PRIMARY KEY (calendar_id, google_id)
);

CREATE TABLE sync_state (
    calendar_id       TEXT PRIMARY KEY REFERENCES calendars(id) ON DELETE CASCADE,
    window_start      INTEGER NOT NULL,
    window_end        INTEGER NOT NULL,
    last_full_sync    TEXT,
    last_incremental  TEXT
);

CREATE TABLE settings (
    key    TEXT PRIMARY KEY,
    value  TEXT NOT NULL
);
"#,
    r#"
CREATE TABLE fired_reminders (
    event_id  TEXT NOT NULL,
    start_ts  INTEGER NOT NULL,
    minutes   INTEGER NOT NULL,
    fire_ts   INTEGER NOT NULL,
    PRIMARY KEY (event_id, start_ts, minutes)
);
CREATE INDEX fired_reminders_fire ON fired_reminders(fire_ts);
"#,
];

const SETTINGS_KEY: &str = "app";

/// Overlap of an event row with [?s, ?e). Zero-length events count when they start inside the range.
const OVERLAP_SQL: &str =
    "(e.start_ts < :e AND (e.end_ts > :s OR (e.end_ts = e.start_ts AND e.start_ts >= :s)))";

pub struct Db {
    conn: Mutex<Connection>,
}

/// Calendar data coming from Google's calendarList, ready to be upserted.
#[derive(Debug, Clone)]
pub struct CalendarUpsert {
    pub google_id: String,
    pub name: String,
    pub description: Option<String>,
    /// Normalized "#RRGGBB".
    pub google_color: String,
    pub access_role: AccessRole,
    pub primary: bool,
    pub time_zone: Option<String>,
    pub default_reminders: Vec<u32>,
}

/// One change of an incremental sync, applied by `Db::apply_incremental`.
#[derive(Debug, Clone)]
pub enum IncrementalOp {
    /// A cancelled event / series: remove rows with this google_id and every instance of it.
    Delete { google_id: String },
    /// A (changed) recurring series: drop the master row and every cached instance, store the RRULEs,
    /// insert the freshly expanded instances.
    ReplaceSeries {
        master_google_id: String,
        recurrence: Vec<String>,
        instances: Vec<CalendarEvent>,
    },
    /// A single event or a modified occurrence: drop its row (and, when `with_instances`, rows of a
    /// series it used to be), then insert `event` (None: it no longer belongs in the cache).
    ReplaceEvent {
        google_id: String,
        with_instances: bool,
        event: Option<Box<CalendarEvent>>,
    },
}

/// Per-calendar sync bookkeeping.
#[derive(Debug, Clone, PartialEq)]
pub struct SyncState {
    pub window_start: i64,
    pub window_end: i64,
    pub last_full_sync: Option<DateTime<Utc>>,
    pub last_incremental: Option<DateTime<Utc>>,
}

/// Opaque event id used by the frontend: "<calendar uuid>:<google event id>".
pub fn event_id(calendar_id: &str, google_id: &str) -> String {
    format!("{calendar_id}:{google_id}")
}

// ---------------------------------------------------------------------------------------------
// Time helpers
// ---------------------------------------------------------------------------------------------

/// Unix seconds of local midnight at the start of `date` (handles DST gaps/overlaps).
pub fn local_midnight_ts(date: NaiveDate) -> i64 {
    local_naive_ts(date.and_time(NaiveTime::MIN))
}

fn local_naive_ts(ndt: NaiveDateTime) -> i64 {
    match Local.from_local_datetime(&ndt) {
        LocalResult::Single(t) => t.timestamp(),
        LocalResult::Ambiguous(a, _) => a.timestamp(),
        // Midnight skipped by a DST jump: the day starts at the first valid instant after it.
        LocalResult::None => match Local.from_local_datetime(&(ndt + Duration::hours(1))) {
            LocalResult::Single(t) | LocalResult::Ambiguous(t, _) => t.timestamp(),
            LocalResult::None => ndt.and_utc().timestamp(),
        },
    }
}

/// Unix seconds for an event boundary ("YYYY-MM-DD" when all-day, RFC3339 otherwise).
pub fn event_time_ts(value: &str, all_day: bool) -> AppResult<i64> {
    if all_day {
        let d = NaiveDate::parse_from_str(value, "%Y-%m-%d")
            .map_err(|_| AppError::Invalid(format!("bad date \"{value}\"")))?;
        Ok(local_midnight_ts(d))
    } else {
        DateTime::parse_from_rfc3339(value)
            .map(|t| t.timestamp())
            .map_err(|_| AppError::Invalid(format!("bad date-time \"{value}\"")))
    }
}

/// Range bound from the frontend: RFC3339, or a bare "YYYY-MM-DD" (local midnight).
pub fn parse_range_bound(value: &str) -> AppResult<i64> {
    if let Ok(t) = DateTime::parse_from_rfc3339(value) {
        return Ok(t.timestamp());
    }
    if let Ok(d) = NaiveDate::parse_from_str(value, "%Y-%m-%d") {
        return Ok(local_midnight_ts(d));
    }
    Err(AppError::Invalid(format!("bad date-time \"{value}\"")))
}

/// [start_ts, end_ts) of an event. A malformed/inverted end collapses to the start.
pub fn event_range_ts(ev: &CalendarEvent) -> AppResult<(i64, i64)> {
    let s = event_time_ts(&ev.start, ev.all_day)?;
    let e = event_time_ts(&ev.end, ev.all_day).unwrap_or(s);
    Ok((s, e.max(s)))
}

// ---------------------------------------------------------------------------------------------
// Enum <-> TEXT helpers (use the serde names so the DB matches the JSON contract)
// ---------------------------------------------------------------------------------------------

fn enum_str<T: Serialize>(v: &T) -> String {
    match serde_json::to_value(v) {
        Ok(serde_json::Value::String(s)) => s,
        _ => String::new(),
    }
}

fn enum_parse<T: DeserializeOwned>(s: &str) -> Option<T> {
    serde_json::from_value(serde_json::Value::String(s.to_string())).ok()
}

fn conv_err(e: impl std::error::Error + Send + Sync + 'static) -> rusqlite::Error {
    rusqlite::Error::FromSqlConversionFailure(0, rusqlite::types::Type::Text, Box::new(e))
}

fn json_col<T: DeserializeOwned>(s: &str) -> rusqlite::Result<T> {
    serde_json::from_str(s).map_err(conv_err)
}

fn parse_utc(s: Option<String>) -> Option<DateTime<Utc>> {
    s.and_then(|s| DateTime::parse_from_rfc3339(&s).ok())
        .map(|t| t.with_timezone(&Utc))
}

fn fmt_utc(t: &DateTime<Utc>) -> String {
    t.to_rfc3339_opts(chrono::SecondsFormat::Millis, true)
}

const ACCOUNT_COLS: &str =
    "id, email, name, picture_url, color, status, last_synced_at, connected_at, \
                            hosted_domain, last_error, granted_scopes";

fn account_from_row(r: &Row) -> rusqlite::Result<Account> {
    let status: String = r.get(5)?;
    let connected: String = r.get(7)?;
    let scopes: String = r.get(10)?;
    Ok(Account {
        id: r.get(0)?,
        email: r.get(1)?,
        name: r.get(2)?,
        picture_url: r.get(3)?,
        color: r.get(4)?,
        status: enum_parse(&status).unwrap_or(AccountStatus::Active),
        last_synced_at: parse_utc(r.get(6)?),
        connected_at: parse_utc(Some(connected)).unwrap_or_else(Utc::now),
        hosted_domain: r.get(8)?,
        last_error: r.get(9)?,
        granted_scopes: serde_json::from_str(&scopes).unwrap_or_default(),
    })
}

const CAL_COLS: &str = "c.id, c.account_id, c.google_id, c.name, c.description, \
                        COALESCE(c.color_override, c.google_color), c.access_role, c.visible, c.notify, \
                        c.is_primary, c.time_zone";

/// Accounts in connection order, then primary first, owned next, then by name.
const CAL_ORDER: &str = "a.connected_at, a.id, c.is_primary DESC, (c.access_role = 'owner') DESC, \
                         c.name COLLATE NOCASE, c.id";

fn calendar_from_row(r: &Row) -> rusqlite::Result<Calendar> {
    let role: String = r.get(6)?;
    Ok(Calendar {
        id: r.get(0)?,
        account_id: r.get(1)?,
        google_id: r.get(2)?,
        name: r.get(3)?,
        description: r.get(4)?,
        color: r.get(5)?,
        access_role: enum_parse(&role).unwrap_or(AccessRole::Reader),
        visible: r.get(7)?,
        notify: r.get(8)?,
        primary: r.get(9)?,
        time_zone: r.get(10)?,
    })
}

fn event_from_row(r: &Row) -> rusqlite::Result<CalendarEvent> {
    let data: String = r.get(0)?;
    json_col(&data)
}

fn insert_event(conn: &Connection, ev: &CalendarEvent) -> AppResult<()> {
    let (s, e) = event_range_ts(ev)?;
    conn.execute(
        "INSERT OR REPLACE INTO events
           (id, calendar_id, account_id, google_id, recurring_event_id, status, start_ts, end_ts, updated, data)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10)",
        params![
            ev.id,
            ev.calendar_id,
            ev.account_id,
            ev.google_id,
            ev.recurring_event_id,
            enum_str(&ev.status),
            s,
            e,
            ev.updated.as_ref().map(fmt_utc),
            serde_json::to_string(ev)?,
        ],
    )?;
    Ok(())
}

impl Db {
    /// Opens (creating if needed) and migrates the database file.
    pub fn open(path: &Path) -> AppResult<Db> {
        let conn = Connection::open(path)?;
        Self::setup(conn)
    }

    /// In-memory database (tests).
    pub fn open_in_memory() -> AppResult<Db> {
        Self::setup(Connection::open_in_memory()?)
    }

    fn setup(mut conn: Connection) -> AppResult<Db> {
        // journal_mode returns a row, so it can't go through execute().
        let _mode: String = conn.query_row("PRAGMA journal_mode = WAL", [], |r| r.get(0))?;
        conn.execute_batch(
            "PRAGMA foreign_keys = ON; PRAGMA synchronous = NORMAL; PRAGMA busy_timeout = 5000;",
        )?;
        Self::migrate(&mut conn)?;
        Ok(Db {
            conn: Mutex::new(conn),
        })
    }

    fn migrate(conn: &mut Connection) -> AppResult<()> {
        let current: i64 = conn.query_row("PRAGMA user_version", [], |r| r.get(0))?;
        let target = MIGRATIONS.len() as i64;
        if current > target {
            return Err(AppError::Storage(format!(
                "database schema v{current} is newer than this app (v{target}); please update Calenvyx"
            )));
        }
        for (i, sql) in MIGRATIONS.iter().enumerate().skip(current as usize) {
            let tx = conn.transaction()?;
            tx.execute_batch(sql)?;
            tx.pragma_update(None, "user_version", (i + 1) as i64)?;
            tx.commit()?;
            log::info!("database migrated to schema v{}", i + 1);
        }
        Ok(())
    }

    fn conn(&self) -> MutexGuard<'_, Connection> {
        // A panic while holding the lock can't leave SQLite in a torn state (statements are atomic and
        // transactions roll back on drop), so recovering from poisoning is safe.
        self.conn.lock().unwrap_or_else(|p| p.into_inner())
    }

    pub fn schema_version(&self) -> AppResult<i64> {
        Ok(self
            .conn()
            .query_row("PRAGMA user_version", [], |r| r.get(0))?)
    }

    // ---------------------------------------------------------------------------------- accounts

    pub fn list_accounts(&self) -> AppResult<Vec<Account>> {
        let conn = self.conn();
        let mut st = conn.prepare(&format!(
            "SELECT {ACCOUNT_COLS} FROM accounts ORDER BY connected_at, id"
        ))?;
        let rows = st
            .query_map([], account_from_row)?
            .collect::<Result<Vec<_>, _>>()?;
        Ok(rows)
    }

    pub fn account_count(&self) -> AppResult<usize> {
        let n: i64 = self
            .conn()
            .query_row("SELECT COUNT(*) FROM accounts", [], |r| r.get(0))?;
        Ok(n as usize)
    }

    pub fn get_account(&self, id: &str) -> AppResult<Option<Account>> {
        let conn = self.conn();
        Ok(conn
            .query_row(
                &format!("SELECT {ACCOUNT_COLS} FROM accounts WHERE id = ?1"),
                [id],
                account_from_row,
            )
            .optional()?)
    }

    pub fn find_account_by_sub(&self, google_sub: &str) -> AppResult<Option<Account>> {
        let conn = self.conn();
        Ok(conn
            .query_row(
                &format!("SELECT {ACCOUNT_COLS} FROM accounts WHERE google_sub = ?1"),
                [google_sub],
                account_from_row,
            )
            .optional()?)
    }

    pub fn insert_account(&self, account: &Account, google_sub: &str) -> AppResult<()> {
        self.conn().execute(
            "INSERT INTO accounts (id, google_sub, email, name, picture_url, color, status, last_synced_at,
                                   connected_at, hosted_domain, last_error, granted_scopes)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12)",
            params![
                account.id,
                google_sub,
                account.email,
                account.name,
                account.picture_url,
                account.color,
                enum_str(&account.status),
                account.last_synced_at.as_ref().map(fmt_utc),
                fmt_utc(&account.connected_at),
                account.hosted_domain,
                account.last_error,
                serde_json::to_string(&account.granted_scopes)?,
            ],
        )?;
        Ok(())
    }

    /// Refreshes profile fields after a reconnect and clears any error / needs-reauth state.
    pub fn update_account_profile(
        &self,
        id: &str,
        email: &str,
        name: Option<&str>,
        picture_url: Option<&str>,
        hosted_domain: Option<&str>,
        granted_scopes: &[String],
    ) -> AppResult<()> {
        let n = self.conn().execute(
            "UPDATE accounts SET email = ?2, name = ?3, picture_url = ?4, hosted_domain = ?5,
                    granted_scopes = ?6, status = 'active', last_error = NULL
             WHERE id = ?1",
            params![
                id,
                email,
                name,
                picture_url,
                hosted_domain,
                serde_json::to_string(granted_scopes)?
            ],
        )?;
        if n == 0 {
            return Err(AppError::NotFound(format!("account {id}")));
        }
        Ok(())
    }

    pub fn set_account_status(
        &self,
        id: &str,
        status: AccountStatus,
        last_error: Option<&str>,
    ) -> AppResult<()> {
        self.conn().execute(
            "UPDATE accounts SET status = ?2, last_error = ?3 WHERE id = ?1",
            params![id, enum_str(&status), last_error],
        )?;
        Ok(())
    }

    /// Successful sync: status active, timestamp, optional non-fatal warning.
    pub fn mark_account_synced(
        &self,
        id: &str,
        at: DateTime<Utc>,
        warning: Option<&str>,
    ) -> AppResult<()> {
        self.conn().execute(
            "UPDATE accounts SET status = 'active', last_synced_at = ?2, last_error = ?3 WHERE id = ?1",
            params![id, fmt_utc(&at), warning],
        )?;
        Ok(())
    }

    /// A sync interrupted by quitting the app leaves `syncing` behind; reset it at startup.
    pub fn reset_transient_statuses(&self) -> AppResult<()> {
        self.conn().execute(
            "UPDATE accounts SET status = 'active' WHERE status = 'syncing'",
            [],
        )?;
        Ok(())
    }

    /// Deletes the account and (cascade) its calendars, events, series and sync state.
    pub fn delete_account(&self, id: &str) -> AppResult<bool> {
        Ok(self
            .conn()
            .execute("DELETE FROM accounts WHERE id = ?1", [id])?
            > 0)
    }

    // --------------------------------------------------------------------------------- calendars

    pub fn list_calendars(&self) -> AppResult<Vec<Calendar>> {
        let conn = self.conn();
        let mut st = conn.prepare(&format!(
            "SELECT {CAL_COLS} FROM calendars c JOIN accounts a ON a.id = c.account_id ORDER BY {CAL_ORDER}"
        ))?;
        let rows = st
            .query_map([], calendar_from_row)?
            .collect::<Result<Vec<_>, _>>()?;
        Ok(rows)
    }

    pub fn list_account_calendars(&self, account_id: &str) -> AppResult<Vec<Calendar>> {
        let conn = self.conn();
        let mut st = conn.prepare(&format!(
            "SELECT {CAL_COLS} FROM calendars c JOIN accounts a ON a.id = c.account_id
             WHERE c.account_id = ?1 ORDER BY {CAL_ORDER}"
        ))?;
        let rows = st
            .query_map([account_id], calendar_from_row)?
            .collect::<Result<Vec<_>, _>>()?;
        Ok(rows)
    }

    pub fn calendar_count(&self, account_id: &str) -> AppResult<usize> {
        let n: i64 = self.conn().query_row(
            "SELECT COUNT(*) FROM calendars WHERE account_id = ?1",
            [account_id],
            |r| r.get(0),
        )?;
        Ok(n as usize)
    }

    pub fn get_calendar(&self, id: &str) -> AppResult<Option<Calendar>> {
        let conn = self.conn();
        Ok(conn
            .query_row(
                &format!("SELECT {CAL_COLS} FROM calendars c WHERE c.id = ?1"),
                [id],
                calendar_from_row,
            )
            .optional()?)
    }

    /// Calendar or AppError::NotFound.
    pub fn require_calendar(&self, id: &str) -> AppResult<Calendar> {
        self.get_calendar(id)?
            .ok_or_else(|| AppError::NotFound("calendar".into()))
    }

    pub fn calendar_default_reminders(&self, id: &str) -> AppResult<Vec<u32>> {
        let conn = self.conn();
        let s: Option<String> = conn
            .query_row(
                "SELECT default_reminders FROM calendars WHERE id = ?1",
                [id],
                |r| r.get(0),
            )
            .optional()?;
        Ok(s.and_then(|s| serde_json::from_str(&s).ok())
            .unwrap_or_default())
    }

    /// Inserts or refreshes a calendar from Google. User-owned fields (visible, notify, color override)
    /// are kept for existing rows; `visible_if_new` applies only on insert. Returns (calendar, inserted).
    pub fn upsert_calendar(
        &self,
        account_id: &str,
        c: &CalendarUpsert,
        visible_if_new: bool,
    ) -> AppResult<(Calendar, bool)> {
        let id = {
            let conn = self.conn();
            let existing: Option<String> = conn
                .query_row(
                    "SELECT id FROM calendars WHERE account_id = ?1 AND google_id = ?2",
                    params![account_id, c.google_id],
                    |r| r.get(0),
                )
                .optional()?;
            let reminders = serde_json::to_string(&c.default_reminders)?;
            match existing {
                Some(id) => {
                    conn.execute(
                        "UPDATE calendars SET name = ?2, description = ?3, google_color = ?4, access_role = ?5,
                                is_primary = ?6, time_zone = ?7, default_reminders = ?8
                         WHERE id = ?1",
                        params![
                            id,
                            c.name,
                            c.description,
                            c.google_color,
                            enum_str(&c.access_role),
                            c.primary,
                            c.time_zone,
                            reminders
                        ],
                    )?;
                    (id, false)
                }
                None => {
                    let id = uuid::Uuid::new_v4().to_string();
                    conn.execute(
                        "INSERT INTO calendars (id, account_id, google_id, name, description, google_color,
                                color_override, access_role, visible, notify, is_primary, time_zone, default_reminders)
                         VALUES (?1, ?2, ?3, ?4, ?5, ?6, NULL, ?7, ?8, 1, ?9, ?10, ?11)",
                        params![
                            id,
                            account_id,
                            c.google_id,
                            c.name,
                            c.description,
                            c.google_color,
                            enum_str(&c.access_role),
                            visible_if_new,
                            c.primary,
                            c.time_zone,
                            reminders
                        ],
                    )?;
                    (id, true)
                }
            }
        };
        let cal = self.require_calendar(&id.0)?;
        Ok((cal, id.1))
    }

    /// Deletes the account's calendars whose Google id is not in `keep`. Returns how many were removed.
    pub fn delete_calendars_except(&self, account_id: &str, keep: &[String]) -> AppResult<usize> {
        let keep: HashSet<&str> = keep.iter().map(String::as_str).collect();
        let mut conn = self.conn();
        let tx = conn.transaction()?;
        let stale: Vec<String> = {
            let mut st = tx.prepare("SELECT id, google_id FROM calendars WHERE account_id = ?1")?;
            let rows = st
                .query_map([account_id], |r| {
                    Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?))
                })?
                .collect::<Result<Vec<_>, _>>()?;
            rows.into_iter()
                .filter(|(_, g)| !keep.contains(g.as_str()))
                .map(|(id, _)| id)
                .collect()
        };
        for id in &stale {
            tx.execute("DELETE FROM calendars WHERE id = ?1", [id])?;
        }
        tx.commit()?;
        Ok(stale.len())
    }

    /// Applies a user patch. `color: Some("")` clears the override. Color must already be normalized.
    pub fn update_calendar(&self, id: &str, patch: &CalendarPatch) -> AppResult<Calendar> {
        {
            let mut conn = self.conn();
            let tx = conn.transaction()?;
            let exists: Option<i64> = tx
                .query_row("SELECT 1 FROM calendars WHERE id = ?1", [id], |r| r.get(0))
                .optional()?;
            if exists.is_none() {
                return Err(AppError::NotFound("calendar".into()));
            }
            if let Some(v) = patch.visible {
                tx.execute(
                    "UPDATE calendars SET visible = ?2 WHERE id = ?1",
                    params![id, v],
                )?;
            }
            if let Some(n) = patch.notify {
                tx.execute(
                    "UPDATE calendars SET notify = ?2 WHERE id = ?1",
                    params![id, n],
                )?;
            }
            if let Some(c) = &patch.color {
                let value = if c.is_empty() { None } else { Some(c.as_str()) };
                tx.execute(
                    "UPDATE calendars SET color_override = ?2 WHERE id = ?1",
                    params![id, value],
                )?;
            }
            tx.commit()?;
        }
        self.require_calendar(id)
    }

    // ------------------------------------------------------------------------------------ events

    pub fn get_event(&self, id: &str) -> AppResult<Option<CalendarEvent>> {
        let conn = self.conn();
        Ok(conn
            .query_row(
                "SELECT data FROM events WHERE id = ?1",
                [id],
                event_from_row,
            )
            .optional()?)
    }

    /// Event or AppError::NotFound.
    pub fn require_event(&self, id: &str) -> AppResult<CalendarEvent> {
        self.get_event(id)?
            .ok_or_else(|| AppError::NotFound("event".into()))
    }

    /// Non-cancelled events of visible calendars overlapping [start_ts, end_ts), ordered by start.
    pub fn list_events(&self, start_ts: i64, end_ts: i64) -> AppResult<Vec<CalendarEvent>> {
        let conn = self.conn();
        let mut st = conn.prepare(&format!(
            "SELECT e.data FROM events e JOIN calendars c ON c.id = e.calendar_id
             WHERE c.visible = 1 AND e.status != 'cancelled' AND {OVERLAP_SQL}
             ORDER BY e.start_ts, e.end_ts DESC, e.id"
        ))?;
        let rows = st
            .query_map(
                rusqlite::named_params! {":s": start_ts, ":e": end_ts},
                event_from_row,
            )?
            .collect::<Result<Vec<_>, _>>()?;
        Ok(rows)
    }

    /// Reminder candidates: non-cancelled events of calendars that are visible with notifications on,
    /// starting in (start_after, start_until], each with its calendar's name. Ordered by start.
    pub fn reminder_candidates(
        &self,
        start_after: i64,
        start_until: i64,
    ) -> AppResult<Vec<(CalendarEvent, String)>> {
        let conn = self.conn();
        let mut st = conn.prepare(
            "SELECT e.data, c.name FROM events e JOIN calendars c ON c.id = e.calendar_id
             WHERE c.visible = 1 AND c.notify = 1 AND e.status != 'cancelled'
               AND e.start_ts > ?1 AND e.start_ts <= ?2
             ORDER BY e.start_ts, e.id",
        )?;
        let rows = st
            .query_map(params![start_after, start_until], |r| {
                Ok((event_from_row(r)?, r.get::<_, String>(1)?))
            })?
            .collect::<Result<Vec<_>, _>>()?;
        Ok(rows)
    }

    /// Records that the reminder (event, start, minutes) was shown. Returns false when it already was.
    pub fn mark_reminder_fired(
        &self,
        event_id: &str,
        start_ts: i64,
        minutes: u32,
        fire_ts: i64,
    ) -> AppResult<bool> {
        let n = self.conn().execute(
            "INSERT OR IGNORE INTO fired_reminders (event_id, start_ts, minutes, fire_ts)
             VALUES (?1, ?2, ?3, ?4)",
            params![event_id, start_ts, minutes, fire_ts],
        )?;
        Ok(n > 0)
    }

    /// Forgets fired reminders due before `before_ts`. Returns how many rows were removed.
    pub fn prune_fired_reminders(&self, before_ts: i64) -> AppResult<usize> {
        Ok(self.conn().execute(
            "DELETE FROM fired_reminders WHERE fire_ts < ?1",
            [before_ts],
        )?)
    }

    pub fn upsert_event(&self, ev: &CalendarEvent) -> AppResult<()> {
        insert_event(&self.conn(), ev)
    }

    /// Incremental changes in one transaction: delete ids (and, for cancelled series masters, all their
    /// instances), then upsert events.
    pub fn apply_event_changes(
        &self,
        calendar_id: &str,
        upserts: &[CalendarEvent],
        deleted_google_ids: &[String],
    ) -> AppResult<()> {
        let mut conn = self.conn();
        let tx = conn.transaction()?;
        for gid in deleted_google_ids {
            tx.execute(
                "DELETE FROM events WHERE calendar_id = ?1 AND (google_id = ?2 OR recurring_event_id = ?2)",
                params![calendar_id, gid],
            )?;
        }
        for ev in upserts {
            insert_event(&tx, ev)?;
        }
        tx.commit()?;
        Ok(())
    }

    /// Makes the cache authoritative for [start_ts, end_ts) of one calendar: removes every cached event
    /// overlapping the range, then inserts `events` (all fetched for that range).
    pub fn replace_events_in_range(
        &self,
        calendar_id: &str,
        start_ts: i64,
        end_ts: i64,
        events: &[CalendarEvent],
    ) -> AppResult<()> {
        self.replace_events_in_range_if(calendar_id, start_ts, end_ts, events, || true)
            .map(|_| ())
    }

    /// `replace_events_in_range`, but only if `still_current()` (checked while the database is locked, so
    /// no other cache write can slip in between) says the snapshot is still valid. Returns whether it
    /// was applied.
    pub fn replace_events_in_range_if(
        &self,
        calendar_id: &str,
        start_ts: i64,
        end_ts: i64,
        events: &[CalendarEvent],
        still_current: impl FnOnce() -> bool,
    ) -> AppResult<bool> {
        let mut conn = self.conn();
        if !still_current() {
            return Ok(false);
        }
        let tx = conn.transaction()?;
        tx.execute(
            &format!("DELETE FROM events AS e WHERE e.calendar_id = :c AND {OVERLAP_SQL}"),
            rusqlite::named_params! {":c": calendar_id, ":s": start_ts, ":e": end_ts},
        )?;
        for ev in events {
            insert_event(&tx, ev)?;
        }
        tx.commit()?;
        Ok(true)
    }

    /// Applies incremental-sync changes in one transaction, only if `still_current()` (checked under the
    /// database lock). Returns whether they were applied.
    pub fn apply_incremental(
        &self,
        calendar_id: &str,
        ops: &[IncrementalOp],
        still_current: impl FnOnce() -> bool,
    ) -> AppResult<bool> {
        let mut conn = self.conn();
        if !still_current() {
            return Ok(false);
        }
        let tx = conn.transaction()?;
        const DELETE_WITH_INSTANCES: &str =
            "DELETE FROM events WHERE calendar_id = ?1 AND (google_id = ?2 OR recurring_event_id = ?2)";
        for op in ops {
            match op {
                IncrementalOp::Delete { google_id } => {
                    tx.execute(DELETE_WITH_INSTANCES, params![calendar_id, google_id])?;
                }
                IncrementalOp::ReplaceSeries {
                    master_google_id,
                    recurrence,
                    instances,
                } => {
                    tx.execute(
                        DELETE_WITH_INSTANCES,
                        params![calendar_id, master_google_id],
                    )?;
                    tx.execute(
                        "INSERT OR REPLACE INTO series (calendar_id, google_id, recurrence) VALUES (?1, ?2, ?3)",
                        params![calendar_id, master_google_id, serde_json::to_string(recurrence)?],
                    )?;
                    for ev in instances {
                        insert_event(&tx, ev)?;
                    }
                }
                IncrementalOp::ReplaceEvent {
                    google_id,
                    with_instances,
                    event,
                } => {
                    if *with_instances {
                        tx.execute(DELETE_WITH_INSTANCES, params![calendar_id, google_id])?;
                    } else {
                        tx.execute(
                            "DELETE FROM events WHERE calendar_id = ?1 AND google_id = ?2",
                            params![calendar_id, google_id],
                        )?;
                    }
                    if let Some(ev) = event {
                        insert_event(&tx, ev)?;
                    }
                }
            }
        }
        tx.commit()?;
        Ok(true)
    }

    pub fn delete_event(&self, id: &str) -> AppResult<()> {
        self.conn()
            .execute("DELETE FROM events WHERE id = ?1", [id])?;
        Ok(())
    }

    /// Removes a series master row and every cached instance of it.
    pub fn delete_series_events(&self, calendar_id: &str, master_google_id: &str) -> AppResult<()> {
        self.conn().execute(
            "DELETE FROM events WHERE calendar_id = ?1 AND (google_id = ?2 OR recurring_event_id = ?2)",
            params![calendar_id, master_google_id],
        )?;
        Ok(())
    }

    // ------------------------------------------------------------------------------------ series

    pub fn get_series(&self, calendar_id: &str, google_id: &str) -> AppResult<Option<Vec<String>>> {
        let conn = self.conn();
        let s: Option<String> = conn
            .query_row(
                "SELECT recurrence FROM series WHERE calendar_id = ?1 AND google_id = ?2",
                params![calendar_id, google_id],
                |r| r.get(0),
            )
            .optional()?;
        Ok(s.and_then(|s| serde_json::from_str(&s).ok()))
    }

    pub fn put_series(
        &self,
        calendar_id: &str,
        google_id: &str,
        recurrence: &[String],
    ) -> AppResult<()> {
        self.conn().execute(
            "INSERT OR REPLACE INTO series (calendar_id, google_id, recurrence) VALUES (?1, ?2, ?3)",
            params![calendar_id, google_id, serde_json::to_string(recurrence)?],
        )?;
        Ok(())
    }

    // -------------------------------------------------------------------------------- sync state

    pub fn get_sync_state(&self, calendar_id: &str) -> AppResult<Option<SyncState>> {
        let conn = self.conn();
        Ok(conn
            .query_row(
                "SELECT window_start, window_end, last_full_sync, last_incremental FROM sync_state WHERE calendar_id = ?1",
                [calendar_id],
                |r| {
                    Ok(SyncState {
                        window_start: r.get(0)?,
                        window_end: r.get(1)?,
                        last_full_sync: parse_utc(r.get(2)?),
                        last_incremental: parse_utc(r.get(3)?),
                    })
                },
            )
            .optional()?)
    }

    pub fn put_sync_state(&self, calendar_id: &str, s: &SyncState) -> AppResult<()> {
        self.conn().execute(
            "INSERT OR REPLACE INTO sync_state (calendar_id, window_start, window_end, last_full_sync, last_incremental)
             VALUES (?1, ?2, ?3, ?4, ?5)",
            params![
                calendar_id,
                s.window_start,
                s.window_end,
                s.last_full_sync.as_ref().map(fmt_utc),
                s.last_incremental.as_ref().map(fmt_utc)
            ],
        )?;
        Ok(())
    }

    pub fn clear_sync_state(&self, calendar_id: &str) -> AppResult<()> {
        self.conn().execute(
            "DELETE FROM sync_state WHERE calendar_id = ?1",
            [calendar_id],
        )?;
        Ok(())
    }

    // ---------------------------------------------------------------------------------- settings

    /// Stored settings, or defaults when missing/unreadable.
    pub fn get_settings(&self) -> AppResult<Settings> {
        let conn = self.conn();
        let s: Option<String> = conn
            .query_row(
                "SELECT value FROM settings WHERE key = ?1",
                [SETTINGS_KEY],
                |r| r.get(0),
            )
            .optional()?;
        Ok(match s {
            Some(s) => serde_json::from_str(&s).unwrap_or_else(|e| {
                log::warn!("stored settings unreadable ({e}); using defaults");
                Settings::default()
            }),
            None => Settings::default(),
        })
    }

    pub fn put_settings(&self, settings: &Settings) -> AppResult<()> {
        self.conn().execute(
            "INSERT OR REPLACE INTO settings (key, value) VALUES (?1, ?2)",
            params![SETTINGS_KEY, serde_json::to_string(settings)?],
        )?;
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn account(id: &str, email: &str) -> Account {
        Account {
            id: id.into(),
            email: email.into(),
            name: Some("Test".into()),
            picture_url: None,
            color: "#3B6FE0".into(),
            status: AccountStatus::Active,
            last_synced_at: None,
            connected_at: Utc::now(),
            hosted_domain: None,
            last_error: None,
            granted_scopes: vec!["openid".into()],
        }
    }

    fn cal_up(gid: &str, role: AccessRole, primary: bool) -> CalendarUpsert {
        CalendarUpsert {
            google_id: gid.into(),
            name: gid.into(),
            description: None,
            google_color: "#9FE1E7".into(),
            access_role: role,
            primary,
            time_zone: Some("America/Los_Angeles".into()),
            default_reminders: vec![10],
        }
    }

    fn event(cal: &Calendar, gid: &str, start: &str, end: &str, all_day: bool) -> CalendarEvent {
        CalendarEvent {
            id: event_id(&cal.id, gid),
            calendar_id: cal.id.clone(),
            account_id: cal.account_id.clone(),
            google_id: gid.into(),
            title: gid.into(),
            description: None,
            location: None,
            start: start.into(),
            end: end.into(),
            all_day,
            time_zone: None,
            recurrence: vec![],
            recurring_event_id: None,
            meet_url: None,
            html_link: None,
            attendees: vec![],
            organizer_email: None,
            self_response: None,
            status: EventStatus::Confirmed,
            reminder_minutes: vec![],
            color: None,
            updated: None,
        }
    }

    fn setup() -> (Db, Calendar) {
        let db = Db::open_in_memory().unwrap();
        db.insert_account(&account("a1", "a@example.com"), "sub-1")
            .unwrap();
        let (cal, inserted) = db
            .upsert_calendar(
                "a1",
                &cal_up("primary@example.com", AccessRole::Owner, true),
                true,
            )
            .unwrap();
        assert!(inserted);
        (db, cal)
    }

    fn ts(s: &str) -> i64 {
        DateTime::parse_from_rfc3339(s).unwrap().timestamp()
    }

    #[test]
    fn migrates_to_latest_version_and_is_idempotent() {
        let db = Db::open_in_memory().unwrap();
        assert_eq!(db.schema_version().unwrap(), MIGRATIONS.len() as i64);
        let mut conn = db.conn();
        Db::migrate(&mut conn).unwrap();
        let fk: i64 = conn
            .query_row("PRAGMA foreign_keys", [], |r| r.get(0))
            .unwrap();
        assert_eq!(fk, 1);
    }

    #[test]
    fn file_db_uses_wal() {
        let dir = std::env::temp_dir().join(format!("calenvyx-test-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let db = Db::open(&dir.join("t.sqlite3")).unwrap();
        let mode: String = db
            .conn()
            .query_row("PRAGMA journal_mode", [], |r| r.get(0))
            .unwrap();
        assert_eq!(mode.to_lowercase(), "wal");
        drop(db);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn account_roundtrip_reconnect_and_status() {
        let (db, _) = setup();
        let a = db.find_account_by_sub("sub-1").unwrap().unwrap();
        assert_eq!(a.email, "a@example.com");
        assert_eq!(a.granted_scopes, vec!["openid".to_string()]);
        assert!(db.find_account_by_sub("nope").unwrap().is_none());

        db.set_account_status("a1", AccountStatus::NeedsReauth, Some("revoked"))
            .unwrap();
        let a = db.get_account("a1").unwrap().unwrap();
        assert_eq!(a.status, AccountStatus::NeedsReauth);
        assert_eq!(a.last_error.as_deref(), Some("revoked"));

        db.update_account_profile(
            "a1",
            "new@example.com",
            Some("New"),
            None,
            Some("corp.com"),
            &["x".into()],
        )
        .unwrap();
        let a = db.get_account("a1").unwrap().unwrap();
        assert_eq!(a.status, AccountStatus::Active);
        assert_eq!(a.last_error, None);
        assert_eq!(a.email, "new@example.com");
        assert_eq!(a.hosted_domain.as_deref(), Some("corp.com"));

        db.set_account_status("a1", AccountStatus::Syncing, None)
            .unwrap();
        db.reset_transient_statuses().unwrap();
        assert_eq!(
            db.get_account("a1").unwrap().unwrap().status,
            AccountStatus::Active
        );

        let now = Utc::now();
        db.mark_account_synced("a1", now, Some("one calendar failed"))
            .unwrap();
        let a = db.get_account("a1").unwrap().unwrap();
        assert_eq!(
            a.last_synced_at.unwrap().timestamp_millis(),
            now.timestamp_millis()
        );
        assert_eq!(a.last_error.as_deref(), Some("one calendar failed"));
        assert_eq!(db.account_count().unwrap(), 1);
    }

    #[test]
    fn calendar_upsert_keeps_user_choices() {
        let (db, cal) = setup();
        assert!(cal.visible && cal.primary && cal.notify);
        assert_eq!(cal.color, "#9FE1E7");
        assert_eq!(cal.access_role, AccessRole::Owner);

        let patched = db
            .update_calendar(
                &cal.id,
                &CalendarPatch {
                    visible: Some(false),
                    color: Some("#123456".into()),
                    notify: Some(false),
                },
            )
            .unwrap();
        assert!(!patched.visible && !patched.notify);
        assert_eq!(patched.color, "#123456");

        let mut again = cal_up("primary@example.com", AccessRole::Writer, true);
        again.name = "Renamed".into();
        again.google_color = "#000000".into();
        let (c2, inserted) = db.upsert_calendar("a1", &again, true).unwrap();
        assert!(!inserted);
        assert_eq!(c2.id, cal.id);
        assert_eq!(c2.name, "Renamed");
        assert!(
            !c2.visible,
            "visibility is a user choice and must survive refresh"
        );
        assert_eq!(c2.color, "#123456", "override wins over Google color");
        assert_eq!(c2.access_role, AccessRole::Writer);

        let cleared = db
            .update_calendar(
                &cal.id,
                &CalendarPatch {
                    color: Some(String::new()),
                    ..Default::default()
                },
            )
            .unwrap();
        assert_eq!(cleared.color, "#000000");
        assert_eq!(db.calendar_default_reminders(&cal.id).unwrap(), vec![10]);
        assert!(matches!(
            db.update_calendar("missing", &CalendarPatch::default()),
            Err(AppError::NotFound(_))
        ));
    }

    #[test]
    fn calendar_ordering_and_pruning() {
        let (db, primary) = setup();
        let (other, _) = db
            .upsert_calendar("a1", &cal_up("b-shared", AccessRole::Reader, false), false)
            .unwrap();
        db.upsert_calendar("a1", &cal_up("a-owned", AccessRole::Owner, false), false)
            .unwrap();
        let names: Vec<_> = db
            .list_calendars()
            .unwrap()
            .into_iter()
            .map(|c| c.google_id)
            .collect();
        assert_eq!(names, vec!["primary@example.com", "a-owned", "b-shared"]);
        assert!(!other.visible);
        assert_eq!(db.calendar_count("a1").unwrap(), 3);

        db.upsert_event(&event(
            &other,
            "e1",
            "2026-12-01T10:00:00Z",
            "2026-12-01T11:00:00Z",
            false,
        ))
        .unwrap();
        let removed = db
            .delete_calendars_except("a1", &[primary.google_id.clone(), "a-owned".into()])
            .unwrap();
        assert_eq!(removed, 1);
        assert!(db.get_calendar(&other.id).unwrap().is_none());
        assert!(
            db.get_event(&event_id(&other.id, "e1")).unwrap().is_none(),
            "events cascade"
        );
    }

    #[test]
    fn list_events_overlap_visibility_and_cancelled() {
        let (db, cal) = setup();
        let (hidden, _) = db
            .upsert_calendar("a1", &cal_up("hidden", AccessRole::Owner, false), false)
            .unwrap();
        db.upsert_event(&event(
            &cal,
            "inside",
            "2026-12-01T10:00:00Z",
            "2026-12-01T11:00:00Z",
            false,
        ))
        .unwrap();
        db.upsert_event(&event(
            &cal,
            "spanning",
            "2026-11-30T10:00:00Z",
            "2026-12-03T11:00:00Z",
            false,
        ))
        .unwrap();
        db.upsert_event(&event(
            &cal,
            "ends-at-start",
            "2026-11-30T10:00:00Z",
            "2026-12-01T00:00:00Z",
            false,
        ))
        .unwrap();
        db.upsert_event(&event(
            &cal,
            "starts-at-end",
            "2026-12-02T00:00:00Z",
            "2026-12-02T01:00:00Z",
            false,
        ))
        .unwrap();
        db.upsert_event(&event(
            &cal,
            "zero",
            "2026-12-01T00:00:00Z",
            "2026-12-01T00:00:00Z",
            false,
        ))
        .unwrap();
        let mut cancelled = event(
            &cal,
            "cancelled",
            "2026-12-01T10:00:00Z",
            "2026-12-01T11:00:00Z",
            false,
        );
        cancelled.status = EventStatus::Cancelled;
        db.upsert_event(&cancelled).unwrap();
        db.upsert_event(&event(
            &hidden,
            "hidden-ev",
            "2026-12-01T10:00:00Z",
            "2026-12-01T11:00:00Z",
            false,
        ))
        .unwrap();

        let got: Vec<_> = db
            .list_events(ts("2026-12-01T00:00:00Z"), ts("2026-12-02T00:00:00Z"))
            .unwrap()
            .into_iter()
            .map(|e| e.google_id)
            .collect();
        assert_eq!(got, vec!["spanning", "zero", "inside"]);
    }

    #[test]
    fn all_day_events_use_local_midnight() {
        let (db, cal) = setup();
        let ev = event(&cal, "allday", "2026-12-01", "2026-12-03", true);
        let (s, e) = event_range_ts(&ev).unwrap();
        let d1 = NaiveDate::from_ymd_opt(2026, 12, 1).unwrap();
        let d3 = NaiveDate::from_ymd_opt(2026, 12, 3).unwrap();
        assert_eq!(
            s,
            Local
                .from_local_datetime(&d1.and_time(NaiveTime::MIN))
                .unwrap()
                .timestamp()
        );
        assert_eq!(
            e,
            Local
                .from_local_datetime(&d3.and_time(NaiveTime::MIN))
                .unwrap()
                .timestamp()
        );
        db.upsert_event(&ev).unwrap();
        // Local day Dec 2 overlaps; local day Dec 3 (exclusive end) does not.
        let dec2 = local_midnight_ts(NaiveDate::from_ymd_opt(2026, 12, 2).unwrap());
        assert_eq!(db.list_events(dec2, dec2 + 86_400).unwrap().len(), 1);
        assert_eq!(db.list_events(e, e + 86_400).unwrap().len(), 0);
        assert_eq!(parse_range_bound("2026-12-01").unwrap(), s);
        assert!(parse_range_bound("tomorrow").is_err());
    }

    #[test]
    fn replace_range_and_incremental_changes() {
        let (db, cal) = setup();
        let a = event(
            &cal,
            "a",
            "2026-12-01T10:00:00Z",
            "2026-12-01T11:00:00Z",
            false,
        );
        let outside = event(
            &cal,
            "outside",
            "2027-06-01T10:00:00Z",
            "2027-06-01T11:00:00Z",
            false,
        );
        db.upsert_event(&a).unwrap();
        db.upsert_event(&outside).unwrap();
        let b = event(
            &cal,
            "b",
            "2026-12-05T10:00:00Z",
            "2026-12-05T11:00:00Z",
            false,
        );
        db.replace_events_in_range(
            &cal.id,
            ts("2026-11-01T00:00:00Z"),
            ts("2027-01-01T00:00:00Z"),
            std::slice::from_ref(&b),
        )
        .unwrap();
        assert!(db.get_event(&a.id).unwrap().is_none());
        assert!(db.get_event(&b.id).unwrap().is_some());
        assert!(
            db.get_event(&outside.id).unwrap().is_some(),
            "rows outside the range are untouched"
        );

        let mut inst1 = event(
            &cal,
            "rec_20261202",
            "2026-12-02T10:00:00Z",
            "2026-12-02T11:00:00Z",
            false,
        );
        inst1.recurring_event_id = Some("rec".into());
        let mut inst2 = event(
            &cal,
            "rec_20261203",
            "2026-12-03T10:00:00Z",
            "2026-12-03T11:00:00Z",
            false,
        );
        inst2.recurring_event_id = Some("rec".into());
        db.apply_event_changes(&cal.id, &[inst1.clone(), inst2.clone()], &[])
            .unwrap();
        assert!(db.get_event(&inst2.id).unwrap().is_some());
        // Cancelling the master removes every instance; cancelling an instance removes just that one.
        db.apply_event_changes(&cal.id, &[], &["rec".into(), "b".into()])
            .unwrap();
        assert!(db.get_event(&inst1.id).unwrap().is_none());
        assert!(db.get_event(&inst2.id).unwrap().is_none());
        assert!(db.get_event(&b.id).unwrap().is_none());

        db.apply_event_changes(&cal.id, &[inst1.clone()], &[])
            .unwrap();
        db.delete_series_events(&cal.id, "rec").unwrap();
        assert!(db.get_event(&inst1.id).unwrap().is_none());
    }

    #[test]
    fn guarded_writes_and_incremental_ops() {
        let (db, cal) = setup();
        let a = event(
            &cal,
            "a",
            "2026-12-01T10:00:00Z",
            "2026-12-01T11:00:00Z",
            false,
        );
        db.upsert_event(&a).unwrap();
        let (s, e) = (ts("2026-11-01T00:00:00Z"), ts("2027-01-01T00:00:00Z"));
        // A stale snapshot (guard says no) must not wipe the row.
        assert!(!db
            .replace_events_in_range_if(&cal.id, s, e, &[], || false)
            .unwrap());
        assert!(db.get_event(&a.id).unwrap().is_some());
        assert!(!db
            .apply_incremental(
                &cal.id,
                &[IncrementalOp::Delete {
                    google_id: "a".into()
                }],
                || false
            )
            .unwrap());
        assert!(db.get_event(&a.id).unwrap().is_some());

        // A single event that became a series: its old row goes, the instances come in.
        let mut i1 = event(
            &cal,
            "a_20261201T100000Z",
            "2026-12-01T10:00:00Z",
            "2026-12-01T11:00:00Z",
            false,
        );
        i1.recurring_event_id = Some("a".into());
        let mut i2 = event(
            &cal,
            "a_20261202T100000Z",
            "2026-12-02T10:00:00Z",
            "2026-12-02T11:00:00Z",
            false,
        );
        i2.recurring_event_id = Some("a".into());
        let mut stale = event(
            &cal,
            "a_20261130T100000Z",
            "2026-11-30T10:00:00Z",
            "2026-11-30T11:00:00Z",
            false,
        );
        stale.recurring_event_id = Some("a".into());
        db.upsert_event(&stale).unwrap();
        let ops = vec![IncrementalOp::ReplaceSeries {
            master_google_id: "a".into(),
            recurrence: vec!["RRULE:FREQ=DAILY".into()],
            instances: vec![i1.clone(), i2.clone()],
        }];
        assert!(db.apply_incremental(&cal.id, &ops, || true).unwrap());
        assert!(
            db.get_event(&a.id).unwrap().is_none(),
            "the old single-event row is gone"
        );
        assert!(
            db.get_event(&stale.id).unwrap().is_none(),
            "occurrences removed by a rule change are gone"
        );
        assert!(db.get_event(&i1.id).unwrap().is_some() && db.get_event(&i2.id).unwrap().is_some());
        assert_eq!(
            db.get_series(&cal.id, "a").unwrap().unwrap(),
            vec!["RRULE:FREQ=DAILY".to_string()]
        );

        // A moved occurrence is replaced; one that left the window is just removed.
        let mut moved = i1.clone();
        moved.title = "moved".into();
        let ops = vec![
            IncrementalOp::ReplaceEvent {
                google_id: i1.google_id.clone(),
                with_instances: false,
                event: Some(Box::new(moved)),
            },
            IncrementalOp::ReplaceEvent {
                google_id: i2.google_id.clone(),
                with_instances: false,
                event: None,
            },
        ];
        assert!(db.apply_incremental(&cal.id, &ops, || true).unwrap());
        assert_eq!(db.get_event(&i1.id).unwrap().unwrap().title, "moved");
        assert!(db.get_event(&i2.id).unwrap().is_none());

        // A series turned back into a single event drops every instance.
        let single = event(
            &cal,
            "a",
            "2026-12-03T10:00:00Z",
            "2026-12-03T11:00:00Z",
            false,
        );
        let ops = vec![IncrementalOp::ReplaceEvent {
            google_id: "a".into(),
            with_instances: true,
            event: Some(Box::new(single.clone())),
        }];
        assert!(db.apply_incremental(&cal.id, &ops, || true).unwrap());
        assert!(db.get_event(&i1.id).unwrap().is_none());
        assert!(db.get_event(&single.id).unwrap().is_some());

        assert!(db
            .apply_incremental(
                &cal.id,
                &[IncrementalOp::Delete {
                    google_id: "a".into()
                }],
                || true
            )
            .unwrap());
        assert!(db.get_event(&single.id).unwrap().is_none());
    }

    #[test]
    fn series_sync_state_settings_and_cascade() {
        let (db, cal) = setup();
        assert!(db.get_series(&cal.id, "rec").unwrap().is_none());
        db.put_series(&cal.id, "rec", &["RRULE:FREQ=WEEKLY;BYDAY=MO".into()])
            .unwrap();
        assert_eq!(
            db.get_series(&cal.id, "rec").unwrap().unwrap(),
            vec!["RRULE:FREQ=WEEKLY;BYDAY=MO".to_string()]
        );

        let now = Utc::now();
        let s = SyncState {
            window_start: 1,
            window_end: 2,
            last_full_sync: Some(now),
            last_incremental: None,
        };
        db.put_sync_state(&cal.id, &s).unwrap();
        let got = db.get_sync_state(&cal.id).unwrap().unwrap();
        assert_eq!(got.window_start, 1);
        assert_eq!(
            got.last_full_sync.unwrap().timestamp_millis(),
            now.timestamp_millis()
        );
        assert!(got.last_incremental.is_none());

        assert_eq!(db.get_settings().unwrap().sync_interval_minutes, 5);
        let st = Settings {
            sync_interval_minutes: 15,
            theme: Theme::Dark,
            week_starts_on: 1,
            default_calendar_id: Some(cal.id.clone()),
            push_updates: true,
            light_palette: "ocean".into(),
            dark_palette: "midnight".into(),
        };
        db.put_settings(&st).unwrap();
        let back = db.get_settings().unwrap();
        assert_eq!(back.sync_interval_minutes, 15);
        assert_eq!(back.light_palette, "ocean");
        assert_eq!(back.dark_palette, "midnight");
        // Settings stored before palettes existed still load, with the default palette.
        let old: Settings = serde_json::from_str(
            r#"{"syncIntervalMinutes":5,"theme":"light","weekStartsOn":0,"defaultCalendarId":null,"pushUpdates":false}"#,
        )
        .unwrap();
        assert_eq!(old.light_palette, crate::models::DEFAULT_PALETTE);
        assert_eq!(old.dark_palette, crate::models::DEFAULT_PALETTE);
        assert_eq!(crate::models::sanitize_palette_id("Bad Id!"), crate::models::DEFAULT_PALETTE);
        assert_eq!(crate::models::sanitize_palette_id(""), crate::models::DEFAULT_PALETTE);
        assert_eq!(crate::models::sanitize_palette_id(&"a".repeat(41)), crate::models::DEFAULT_PALETTE);
        assert_eq!(crate::models::sanitize_palette_id("sea-2"), "sea-2");
        assert_eq!(back.theme, Theme::Dark);
        assert_eq!(back.default_calendar_id.as_deref(), Some(cal.id.as_str()));

        db.upsert_event(&event(
            &cal,
            "x",
            "2026-12-01T10:00:00Z",
            "2026-12-01T11:00:00Z",
            false,
        ))
        .unwrap();
        assert!(db.delete_account("a1").unwrap());
        assert!(db.get_calendar(&cal.id).unwrap().is_none());
        assert!(db.get_series(&cal.id, "rec").unwrap().is_none());
        assert!(db.get_sync_state(&cal.id).unwrap().is_none());
        assert!(db.get_event(&event_id(&cal.id, "x")).unwrap().is_none());
        assert!(!db.delete_account("a1").unwrap());
    }

    #[test]
    fn foreign_keys_reject_orphans() {
        let db = Db::open_in_memory().unwrap();
        let cal = Calendar {
            id: "ghost".into(),
            account_id: "nobody".into(),
            google_id: "g".into(),
            name: "g".into(),
            description: None,
            color: "#000000".into(),
            access_role: AccessRole::Owner,
            visible: true,
            notify: true,
            primary: false,
            time_zone: None,
        };
        let ev = event(
            &cal,
            "e",
            "2026-12-01T10:00:00Z",
            "2026-12-01T11:00:00Z",
            false,
        );
        assert!(db.upsert_event(&ev).is_err());
        assert!(db
            .upsert_calendar("nobody", &cal_up("g", AccessRole::Owner, false), true)
            .is_err());
    }

    #[test]
    fn reminder_candidates_respect_notify_visibility_and_status() {
        let (db, cal) = setup();
        let mut a = event(
            &cal,
            "a",
            "2026-12-01T14:00:00Z",
            "2026-12-01T15:00:00Z",
            false,
        );
        a.reminder_minutes = vec![10];
        let mut gone = event(
            &cal,
            "gone",
            "2026-12-01T14:00:00Z",
            "2026-12-01T15:00:00Z",
            false,
        );
        gone.status = EventStatus::Cancelled;
        let later = event(
            &cal,
            "later",
            "2026-12-03T14:00:00Z",
            "2026-12-03T15:00:00Z",
            false,
        );
        db.apply_event_changes(&cal.id, &[a, gone, later], &[])
            .unwrap();

        let from = ts("2026-12-01T13:00:00Z");
        let until = ts("2026-12-02T13:00:00Z");
        let got = db.reminder_candidates(from, until).unwrap();
        assert_eq!(got.len(), 1);
        assert_eq!(got[0].0.google_id, "a");
        assert_eq!(got[0].1, cal.name);

        db.update_calendar(
            &cal.id,
            &CalendarPatch {
                notify: Some(false),
                ..Default::default()
            },
        )
        .unwrap();
        assert!(db.reminder_candidates(from, until).unwrap().is_empty());
    }

    #[test]
    fn fired_reminders_are_recorded_once_and_pruned() {
        let db = Db::open_in_memory().unwrap();
        assert!(db.mark_reminder_fired("c:e", 1_000, 10, 400).unwrap());
        assert!(!db.mark_reminder_fired("c:e", 1_000, 10, 400).unwrap());
        assert!(db.mark_reminder_fired("c:e", 1_000, 5, 700).unwrap());
        assert!(db.mark_reminder_fired("c:e", 2_000, 10, 1_400).unwrap());
        assert_eq!(db.prune_fired_reminders(701).unwrap(), 2);
        assert!(db.mark_reminder_fired("c:e", 1_000, 10, 400).unwrap());
    }
}
