//! Sync engine. OWNER: data/sync agent.
//!
//! Window: [first day of (current month − 3), first day of (current month + 13)) in local time.
//! Per account (accounts in parallel, one sync at a time per account):
//!   1. refresh the calendar list (upsert, prune calendars Google no longer lists; calendars discovered
//!      after sign-in default to hidden),
//!   2. for each VISIBLE calendar: full sync of the window when never synced / window shifted / last full
//!      sync older than a day, otherwise incremental (updatedMin = last_incremental − 5 min,
//!      showDeleted=true, singleEvents=false, no time bounds → every change is reported: cancelled events
//!      are deleted, changed series are re-expanded with events.instances, events that left the window
//!      are dropped). Instances of recurring series get the series' RRULEs from the `series` table (each
//!      master fetched once with events.get).
//!
//! A sync snapshot is only applied if no user write hit that calendar's cache while it was being listed
//! (per-calendar write generation, checked under the DB lock); otherwise it is listed again.
//!
//! Emits EVENT_SYNC_STATUS (syncing → active | needs_reauth | error) and EVENT_DATA_CHANGED.
//! ReauthRequired anywhere → account status needs_reauth and no more syncing until it is reconnected.
//! Other fatal errors (Keychain, network, storage, missing credentials) stop the account's run (and any
//! in-flight series fetches) and leave the account in status error with the message.
use crate::db::{self, IncrementalOp, SyncState};
use crate::error::{AppError, AppResult};
use crate::google::{self, EventContext, EventsQuery, GEvent};
use crate::models::*;
use crate::state::AppState;
use chrono::{DateTime, Datelike, Local, NaiveDate, TimeZone, Utc};
use std::collections::{HashMap, HashSet};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use tauri::{AppHandle, Emitter, Manager};
use tokio::sync::{Notify, Semaphore};
use tokio::task::JoinSet;

const STARTUP_DELAY: Duration = Duration::from_secs(3);
const INCREMENTAL_OVERLAP_MINUTES: i64 = 5;
const FULL_RESYNC_AFTER_HOURS: i64 = 24;
/// How often a sync re-lists a calendar when a user write made its snapshot stale before it was applied.
const STALE_SNAPSHOT_RETRIES: usize = 2;
/// How long an on-demand (outside the window) range fetch is considered fresh.
const ON_DEMAND_TTL: Duration = Duration::from_secs(5 * 60);
/// After a failed on-demand fetch (e.g. offline), serve the cache without retrying for this long.
const ON_DEMAND_FAILURE_TTL: Duration = Duration::from_secs(60);
const SERIES_FETCH_CONCURRENCY: usize = 6;
const MIN_INTERVAL_MINUTES: u32 = 1;
const MAX_INTERVAL_MINUTES: u32 = 24 * 60;
pub const REAUTH_MESSAGE: &str =
    "Google access expired or was revoked. Reconnect this account to keep it in sync.";

/// Decides how newly discovered calendars are shown.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum NewCalendarVisibility {
    /// Sign-in defaults: primary + owned calendars visible, everything else hidden.
    SignInDefaults,
    /// Background refresh: hidden, unless the account has no calendars yet (first import).
    Auto,
}

struct FetchedRange {
    start: i64,
    end: i64,
    at: Instant,
    ok: bool,
}

impl FetchedRange {
    fn is_live(&self) -> bool {
        self.at.elapsed()
            < if self.ok {
                ON_DEMAND_TTL
            } else {
                ON_DEMAND_FAILURE_TTL
            }
    }
}

/// An on-demand fetch that is still running.
struct InFlightRange {
    token: u64,
    start: i64,
    end: i64,
    /// Another caller skipped its own fetch because of this one (and was answered from the cache).
    others_waiting: bool,
}

/// Whether an on-demand range of a calendar must be fetched.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum RangeStatus {
    Needed,
    Fresh,
    InFlight,
}

/// Shared sync coordination state (lives in AppState).
pub struct SyncCoordinator {
    trigger: Notify,
    account_locks: Mutex<HashMap<String, Arc<tokio::sync::Mutex<()>>>>,
    fetched_ranges: Mutex<HashMap<String, Vec<FetchedRange>>>,
    in_flight: Mutex<HashMap<String, Vec<InFlightRange>>>,
    next_token: AtomicU64,
    /// Per calendar: bumped by every user write (after Google accepted it, before the cache is written).
    /// A sync snapshot listed before a bump is stale and is dropped instead of applied.
    write_gens: Mutex<HashMap<String, u64>>,
}

impl Default for SyncCoordinator {
    fn default() -> Self {
        SyncCoordinator {
            trigger: Notify::new(),
            account_locks: Mutex::new(HashMap::new()),
            fetched_ranges: Mutex::new(HashMap::new()),
            in_flight: Mutex::new(HashMap::new()),
            next_token: AtomicU64::new(1),
            write_gens: Mutex::new(HashMap::new()),
        }
    }
}

fn lock_ok<T>(m: &Mutex<T>) -> std::sync::MutexGuard<'_, T> {
    m.lock().unwrap_or_else(|p| p.into_inner())
}

impl SyncCoordinator {
    /// The per-account lock that serializes syncs of one account.
    pub fn account_lock(&self, account_id: &str) -> Arc<tokio::sync::Mutex<()>> {
        lock_ok(&self.account_locks)
            .entry(account_id.to_string())
            .or_default()
            .clone()
    }

    /// Drops bookkeeping for a removed account.
    pub fn forget_account(&self, account_id: &str, calendar_ids: &[String]) {
        lock_ok(&self.account_locks).remove(account_id);
        let mut ranges = lock_ok(&self.fetched_ranges);
        for id in calendar_ids {
            ranges.remove(id);
        }
    }

    /// The calendar's write generation (see `write_gens`).
    pub fn write_generation(&self, calendar_id: &str) -> u64 {
        lock_ok(&self.write_gens)
            .get(calendar_id)
            .copied()
            .unwrap_or(0)
    }

    /// Call after a user write was accepted by Google and BEFORE its result is written to the cache:
    /// any sync snapshot listed earlier is discarded, and on-demand ranges are refetched.
    pub fn note_local_write(&self, calendar_id: &str) {
        *lock_ok(&self.write_gens)
            .entry(calendar_id.to_string())
            .or_insert(0) += 1;
        self.invalidate_ranges(calendar_id);
    }

    fn range_recently_fetched(&self, calendar_id: &str, start: i64, end: i64) -> bool {
        let mut map = lock_ok(&self.fetched_ranges);
        let Some(list) = map.get_mut(calendar_id) else {
            return false;
        };
        list.retain(FetchedRange::is_live);
        list.iter().any(|r| r.start <= start && end <= r.end)
    }

    /// Fresh / being fetched right now (the caller is noted as waiting) / needs a fetch.
    fn range_status(&self, calendar_id: &str, start: i64, end: i64) -> RangeStatus {
        if let Some(list) = lock_ok(&self.in_flight).get_mut(calendar_id) {
            if let Some(f) = list.iter_mut().find(|f| f.start <= start && end <= f.end) {
                f.others_waiting = true;
                return RangeStatus::InFlight;
            }
        }
        if self.range_recently_fetched(calendar_id, start, end) {
            RangeStatus::Fresh
        } else {
            RangeStatus::Needed
        }
    }

    fn begin_fetch(&self, calendar_id: &str, start: i64, end: i64) -> u64 {
        let token = self.next_token.fetch_add(1, Ordering::Relaxed);
        lock_ok(&self.in_flight)
            .entry(calendar_id.to_string())
            .or_default()
            .push(InFlightRange {
                token,
                start,
                end,
                others_waiting: false,
            });
        token
    }

    /// Ends an in-flight fetch; returns whether another caller relied on it.
    fn end_fetch(&self, calendar_id: &str, token: u64) -> bool {
        let mut map = lock_ok(&self.in_flight);
        let Some(list) = map.get_mut(calendar_id) else {
            return false;
        };
        let waiting = list
            .iter()
            .find(|f| f.token == token)
            .is_some_and(|f| f.others_waiting);
        list.retain(|f| f.token != token);
        if list.is_empty() {
            map.remove(calendar_id);
        }
        waiting
    }

    fn record_range(&self, calendar_id: &str, start: i64, end: i64, ok: bool) {
        lock_ok(&self.fetched_ranges)
            .entry(calendar_id.to_string())
            .or_default()
            .push(FetchedRange {
                start,
                end,
                at: Instant::now(),
                ok,
            });
    }

    /// Forget on-demand fetches of a calendar (e.g. after a write or a full sync).
    pub fn invalidate_ranges(&self, calendar_id: &str) {
        lock_ok(&self.fetched_ranges).remove(calendar_id);
    }
}

// ---------------------------------------------------------------------------------------------
// Window
// ---------------------------------------------------------------------------------------------

/// The synced window as local dates: [first of (month − 3), first of (month + 13)).
pub fn sync_window_dates(today: NaiveDate) -> (NaiveDate, NaiveDate) {
    let m = today.year() * 12 + today.month0() as i32;
    let first = |m: i32| {
        NaiveDate::from_ymd_opt(m.div_euclid(12), m.rem_euclid(12) as u32 + 1, 1).unwrap_or(today)
    };
    (first(m - 3), first(m + 13))
}

/// The current window as unix seconds (local midnight) and UTC instants for the API.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Window {
    pub start_ts: i64,
    pub end_ts: i64,
}

impl Window {
    pub fn current() -> Window {
        let (s, e) = sync_window_dates(Local::now().date_naive());
        Window {
            start_ts: db::local_midnight_ts(s),
            end_ts: db::local_midnight_ts(e),
        }
    }
    pub fn start_utc(&self) -> DateTime<Utc> {
        ts_utc(self.start_ts)
    }
    pub fn end_utc(&self) -> DateTime<Utc> {
        ts_utc(self.end_ts)
    }
}

fn ts_utc(ts: i64) -> DateTime<Utc> {
    Utc.timestamp_opt(ts, 0).single().unwrap_or_else(Utc::now)
}

// ---------------------------------------------------------------------------------------------
// Events to the frontend
// ---------------------------------------------------------------------------------------------

pub fn emit_status(
    app: &AppHandle,
    account_id: &str,
    status: AccountStatus,
    last_synced_at: Option<DateTime<Utc>>,
    error: Option<String>,
) {
    let payload = SyncStatusPayload {
        account_id: account_id.to_string(),
        status,
        last_synced_at,
        error,
    };
    if let Err(e) = app.emit(EVENT_SYNC_STATUS, payload) {
        log::warn!("emit {EVENT_SYNC_STATUS} failed: {e}");
    }
}

pub fn emit_data_changed(
    app: &AppHandle,
    account_id: Option<&str>,
    calendars: bool,
    events: bool,
    accounts: bool,
) {
    let payload = DataChangedPayload {
        account_id: account_id.map(str::to_string),
        calendars,
        events,
        accounts,
    };
    if let Err(e) = app.emit(EVENT_DATA_CHANGED, payload) {
        log::warn!("emit {EVENT_DATA_CHANGED} failed: {e}");
    }
}

/// Marks the account as needing a reconnect (stops its syncing) and tells the frontend.
pub fn mark_needs_reauth(app: &AppHandle, account_id: &str) {
    let state = app.state::<AppState>();
    let Ok(Some(account)) = state.db.get_account(account_id) else {
        return;
    };
    if let Err(e) =
        state
            .db
            .set_account_status(account_id, AccountStatus::NeedsReauth, Some(REAUTH_MESSAGE))
    {
        log::warn!("couldn't persist needs_reauth for {account_id}: {e}");
    }
    if account.status != AccountStatus::NeedsReauth {
        log::warn!("account {account_id} needs to be reconnected");
    }
    emit_status(
        app,
        account_id,
        AccountStatus::NeedsReauth,
        account.last_synced_at,
        Some(REAUTH_MESSAGE.into()),
    );
    emit_data_changed(app, Some(account_id), false, false, true);
}

/// Reacts to errors from any Google call (currently: ReauthRequired → needs_reauth).
pub fn handle_api_error(app: &AppHandle, err: &AppError) {
    if let AppError::ReauthRequired(account_id) = err {
        mark_needs_reauth(app, account_id);
    }
}

/// Errors that abort a whole account sync (vs. a single calendar failing).
fn is_fatal(e: &AppError) -> bool {
    matches!(
        e,
        AppError::ReauthRequired(_)
            | AppError::MissingCredentials
            | AppError::Keychain(_)
            | AppError::Network(_)
            | AppError::Storage(_)
    )
}

// ---------------------------------------------------------------------------------------------
// Calendar list
// ---------------------------------------------------------------------------------------------

/// Fetches the account's calendar list and upserts it; calendars no longer listed are deleted.
pub async fn refresh_calendar_list(
    state: &AppState,
    account_id: &str,
    mode: NewCalendarVisibility,
) -> AppResult<()> {
    let entries = state.google.calendar_list(account_id).await?;
    let sign_in_defaults = match mode {
        NewCalendarVisibility::SignInDefaults => true,
        NewCalendarVisibility::Auto => state.db.calendar_count(account_id)? == 0,
    };
    let mut keep = Vec::with_capacity(entries.len());
    for entry in &entries {
        let up = google::map_calendar(entry);
        let visible = sign_in_defaults && (up.primary || up.access_role == AccessRole::Owner);
        let (cal, inserted) = state.db.upsert_calendar(account_id, &up, visible)?;
        if inserted {
            log::info!("new calendar {} (visible: {})", cal.id, cal.visible);
        }
        keep.push(up.google_id);
    }
    let removed = state.db.delete_calendars_except(account_id, &keep)?;
    if removed > 0 {
        log::info!("removed {removed} calendar(s) no longer listed for account {account_id}");
    }
    Ok(())
}

// ---------------------------------------------------------------------------------------------
// Event mapping helpers
// ---------------------------------------------------------------------------------------------

fn map_all(
    cal: &Calendar,
    defaults: &[u32],
    items: &[GEvent],
    series: &HashMap<String, Vec<String>>,
) -> Vec<CalendarEvent> {
    let ctx = EventContext {
        calendar_id: &cal.id,
        account_id: &cal.account_id,
        default_reminders: defaults,
    };
    items
        .iter()
        .filter_map(|g| {
            let rec = g
                .recurring_event_id
                .as_ref()
                .and_then(|r| series.get(r))
                .map(Vec::as_slice);
            match google::map_event(g, &ctx, rec) {
                Ok(ev) => Some(ev),
                Err(e) => {
                    log::debug!("skipping unmappable event in calendar {}: {e}", cal.id);
                    None
                }
            }
        })
        .collect()
}

/// RRULEs for every series referenced by `items`. Cached masters are reused unless `refresh`; missing
/// ones are fetched (bounded concurrency) and stored. A master we can't read gets an empty recurrence.
pub async fn resolve_series(
    state: &AppState,
    cal: &Calendar,
    items: &[GEvent],
    refresh: bool,
) -> AppResult<HashMap<String, Vec<String>>> {
    let ids: HashSet<&str> = items
        .iter()
        .filter_map(|g| g.recurring_event_id.as_deref())
        .collect();
    let mut out = HashMap::new();
    let mut to_fetch = Vec::new();
    for id in ids {
        if !refresh {
            if let Some(rec) = state.db.get_series(&cal.id, id)? {
                out.insert(id.to_string(), rec);
                continue;
            }
        }
        to_fetch.push(id.to_string());
    }
    if to_fetch.is_empty() {
        return Ok(out);
    }

    let sem = Arc::new(Semaphore::new(SERIES_FETCH_CONCURRENCY));
    let mut set = JoinSet::new();
    for id in to_fetch {
        let client = state.google.clone();
        let (account, gcal, sem) = (cal.account_id.clone(), cal.google_id.clone(), sem.clone());
        set.spawn(async move {
            let _permit = sem.acquire_owned().await.ok();
            let r = client.events_get(&account, &gcal, &id).await;
            (id, r)
        });
    }
    while let Some(joined) = set.join_next().await {
        let (id, r) =
            joined.map_err(|e| AppError::Other(format!("series fetch task failed: {e}")))?;
        let rec = match r {
            Ok(master) => master.recurrence.unwrap_or_default(),
            Err(e) if is_fatal(&e) => return Err(e), // dropping the JoinSet aborts the rest
            Err(e) => {
                log::debug!(
                    "couldn't load series master {id} of calendar {}: {e}",
                    cal.id
                );
                match state.db.get_series(&cal.id, &id)? {
                    Some(cached) => {
                        out.insert(id, cached);
                        continue;
                    }
                    None => Vec::new(),
                }
            }
        };
        state.db.put_series(&cal.id, &id, &rec)?;
        out.insert(id, rec);
    }
    Ok(out)
}

// ---------------------------------------------------------------------------------------------
// Calendar sync
// ---------------------------------------------------------------------------------------------

/// Syncs one calendar. Returns whether cached events (may) have changed.
async fn sync_calendar(state: &AppState, cal: &Calendar, window: Window) -> AppResult<bool> {
    for _ in 0..=STALE_SNAPSHOT_RETRIES {
        if let Some(changed) = sync_calendar_once(state, cal, window).await? {
            return Ok(changed);
        }
        log::debug!(
            "calendar {}: a local write landed during the sync; listing again",
            cal.id
        );
    }
    // The user's writes are already in the cache; the next round catches up with everything else.
    Ok(false)
}

/// True when the event overlaps the window (same rule as the cache's range queries).
fn overlaps_window(ev: &CalendarEvent, window: Window) -> bool {
    match db::event_range_ts(ev) {
        Ok((s, e)) => {
            s < window.end_ts && (e > window.start_ts || (e == s && s >= window.start_ts))
        }
        Err(_) => false,
    }
}

/// Turns an incremental batch (singleEvents=false: masters, exceptions, single events, cancellations)
/// into cache operations. A changed series is re-expanded in the window with events.instances, so
/// occurrences removed by a rule change disappear, a single event that became a series loses its old
/// row, and occurrences get their current times. Anything that moved out of the window is removed.
async fn incremental_ops(
    state: &AppState,
    cal: &Calendar,
    defaults: &[u32],
    window: Window,
    items: Vec<GEvent>,
) -> AppResult<Vec<IncrementalOp>> {
    let ctx = EventContext {
        calendar_id: &cal.id,
        account_id: &cal.account_id,
        default_reminders: defaults,
    };
    let mut masters: Vec<(String, Vec<String>)> = Vec::new();
    let mut rest: Vec<GEvent> = Vec::new();
    let mut ops: Vec<IncrementalOp> = Vec::new();
    let mut tail: Vec<IncrementalOp> = Vec::new();
    for g in items {
        if g.is_cancelled() {
            tail.push(IncrementalOp::Delete { google_id: g.id });
        } else if g.recurring_event_id.is_none()
            && g.recurrence.as_ref().is_some_and(|r| !r.is_empty())
        {
            let rec = g.recurrence.clone().unwrap_or_default();
            masters.push((g.id, rec));
        } else {
            rest.push(g);
        }
    }

    for (id, recurrence) in &masters {
        let fetched = state
            .google
            .events_instances(
                &cal.account_id,
                &cal.google_id,
                id,
                window.start_utc(),
                window.end_utc(),
            )
            .await;
        match fetched {
            Ok(list) => {
                let instances = list
                    .iter()
                    .filter(|i| !i.is_cancelled())
                    .filter_map(|i| google::map_event(i, &ctx, Some(recurrence)).ok())
                    .collect();
                ops.push(IncrementalOp::ReplaceSeries {
                    master_google_id: id.clone(),
                    recurrence: recurrence.clone(),
                    instances,
                });
            }
            // Deleted since it was listed.
            Err(AppError::NotFound(_)) => tail.push(IncrementalOp::Delete {
                google_id: id.clone(),
            }),
            Err(e) => return Err(e),
        }
    }

    let batch_series: HashMap<&str, &[String]> = masters
        .iter()
        .map(|(id, r)| (id.as_str(), r.as_slice()))
        .collect();
    let need: Vec<GEvent> = rest
        .iter()
        .filter(|g| {
            g.recurring_event_id
                .as_deref()
                .is_some_and(|r| !batch_series.contains_key(r))
        })
        .cloned()
        .collect();
    let known = resolve_series(state, cal, &need, false).await?;
    for g in &rest {
        let rec = g.recurring_event_id.as_deref().and_then(|r| {
            batch_series
                .get(r)
                .copied()
                .or_else(|| known.get(r).map(Vec::as_slice))
        });
        let event = match google::map_event(g, &ctx, rec) {
            Ok(ev) => overlaps_window(&ev, window).then(|| Box::new(ev)),
            Err(e) => {
                log::debug!("skipping unmappable event in calendar {}: {e}", cal.id);
                None
            }
        };
        ops.push(IncrementalOp::ReplaceEvent {
            google_id: g.id.clone(),
            // A plain event may have been a series before: drop its old instances too.
            with_instances: g.recurring_event_id.is_none(),
            event,
        });
    }
    ops.extend(tail);
    Ok(ops)
}

/// One sync attempt. None: a user write landed while Google was being listed, so the snapshot may be
/// older than the cache and was dropped (nothing applied, sync state unchanged).
async fn sync_calendar_once(
    state: &AppState,
    cal: &Calendar,
    window: Window,
) -> AppResult<Option<bool>> {
    let started = Utc::now();
    let generation = state.sync.write_generation(&cal.id);
    let still_current = || state.sync.write_generation(&cal.id) == generation;
    let defaults = state.db.calendar_default_reminders(&cal.id)?;
    let prev = state.db.get_sync_state(&cal.id)?;

    if let Some(prev) = &prev {
        let same_window = prev.window_start == window.start_ts && prev.window_end == window.end_ts;
        let full_is_fresh = prev
            .last_full_sync
            .is_some_and(|t| started - t < chrono::Duration::hours(FULL_RESYNC_AFTER_HOURS));
        if let (true, true, Some(last)) = (same_window, full_is_fresh, prev.last_incremental) {
            // Not limited to the window and not expanded: Google then reports every change, including
            // events that moved out of the window and series whose rule changed.
            let query = EventsQuery {
                time_min: None,
                time_max: None,
                updated_min: Some(last - chrono::Duration::minutes(INCREMENTAL_OVERLAP_MINUTES)),
                show_deleted: true,
                single_events: false,
            };
            match state
                .google
                .events_list(&cal.account_id, &cal.google_id, &query)
                .await
            {
                Ok(items) => {
                    let changed = !items.is_empty();
                    let ops = incremental_ops(state, cal, &defaults, window, items).await?;
                    if !state.db.apply_incremental(&cal.id, &ops, still_current)? {
                        return Ok(None);
                    }
                    state.db.put_sync_state(
                        &cal.id,
                        &SyncState {
                            last_incremental: Some(started),
                            ..prev.clone()
                        },
                    )?;
                    if changed {
                        // Rows of on-demand ranges outside the window may have changed too.
                        state.sync.invalidate_ranges(&cal.id);
                        log::debug!("calendar {}: {} incremental change(s)", cal.id, ops.len());
                    }
                    return Ok(Some(changed));
                }
                // 410 "updatedMin too old" (or similar): fall back to a full sync.
                Err(AppError::NotFound(msg)) => log::info!(
                    "incremental sync of {} rejected ({msg}); doing a full sync",
                    cal.id
                ),
                Err(e) => return Err(e),
            }
        }
    }

    let query = EventsQuery {
        time_min: Some(window.start_utc()),
        time_max: Some(window.end_utc()),
        updated_min: None,
        show_deleted: false,
        single_events: true,
    };
    let items = state
        .google
        .events_list(&cal.account_id, &cal.google_id, &query)
        .await?;
    let live: Vec<GEvent> = items.into_iter().filter(|g| !g.is_cancelled()).collect();
    let series = resolve_series(state, cal, &live, false).await?;
    let events = map_all(cal, &defaults, &live, &series);
    if !state.db.replace_events_in_range_if(
        &cal.id,
        window.start_ts,
        window.end_ts,
        &events,
        still_current,
    )? {
        return Ok(None);
    }
    state.db.put_sync_state(
        &cal.id,
        &SyncState {
            window_start: window.start_ts,
            window_end: window.end_ts,
            last_full_sync: Some(started),
            last_incremental: Some(started),
        },
    )?;
    state.sync.invalidate_ranges(&cal.id);
    log::debug!("calendar {}: full sync, {} events", cal.id, events.len());
    Ok(Some(true))
}

struct AccountOutcome {
    calendars_changed: bool,
    events_changed: bool,
    warnings: Vec<String>,
}

async fn run_account_sync(state: &AppState, account_id: &str) -> AppResult<AccountOutcome> {
    let before = state.db.list_account_calendars(account_id)?;
    refresh_calendar_list(state, account_id, NewCalendarVisibility::Auto).await?;
    let after = state.db.list_account_calendars(account_id)?;
    let calendars_changed = serde_json::to_string(&before)? != serde_json::to_string(&after)?;

    let window = Window::current();
    let mut events_changed = calendars_changed;
    let mut warnings = Vec::new();
    for cal in after.iter().filter(|c| c.visible) {
        match sync_calendar(state, cal, window).await {
            Ok(changed) => events_changed |= changed,
            Err(e) if is_fatal(&e) => return Err(e),
            Err(e) => {
                log::warn!("sync of calendar {} failed: {e}", cal.id);
                warnings.push(format!("Couldn't sync “{}”: {e}", cal.name));
            }
        }
    }
    Ok(AccountOutcome {
        calendars_changed,
        events_changed,
        warnings,
    })
}

/// Syncs one account now (waits for an in-flight sync of the same account first).
pub async fn sync_account(app: &AppHandle, account_id: &str) -> AppResult<()> {
    let state = app.state::<AppState>();
    if state.oauth.is_none() {
        return Err(AppError::MissingCredentials);
    }
    let lock = state.sync.account_lock(account_id);
    let _guard = lock.lock().await;

    let account = state
        .db
        .get_account(account_id)?
        .ok_or_else(|| AppError::NotFound("account".into()))?;
    if account.status == AccountStatus::NeedsReauth {
        return Err(AppError::ReauthRequired(account_id.to_string()));
    }
    state.db.set_account_status(
        account_id,
        AccountStatus::Syncing,
        account.last_error.as_deref(),
    )?;
    emit_status(
        app,
        account_id,
        AccountStatus::Syncing,
        account.last_synced_at,
        account.last_error.clone(),
    );

    let result = run_account_sync(&state, account_id).await;

    // The account may have been removed while we were talking to Google.
    if state.db.get_account(account_id)?.is_none() {
        log::info!("account {account_id} was removed during sync");
        return Ok(());
    }
    match result {
        Ok(outcome) => {
            let now = Utc::now();
            let warning = match outcome.warnings.len() {
                0 => None,
                1 => outcome.warnings.first().cloned(),
                n => outcome
                    .warnings
                    .first()
                    .map(|w| format!("{w} (and {} more)", n - 1)),
            };
            state
                .db
                .mark_account_synced(account_id, now, warning.as_deref())?;
            emit_status(app, account_id, AccountStatus::Active, Some(now), warning);
            emit_data_changed(
                app,
                Some(account_id),
                outcome.calendars_changed,
                outcome.events_changed,
                true,
            );
            Ok(())
        }
        Err(e @ AppError::ReauthRequired(_)) => {
            mark_needs_reauth(app, account_id);
            Err(e)
        }
        Err(e) => {
            let msg = e.to_string();
            log::warn!("sync of account {account_id} failed: {msg}");
            state
                .db
                .set_account_status(account_id, AccountStatus::Error, Some(&msg))?;
            emit_status(
                app,
                account_id,
                AccountStatus::Error,
                account.last_synced_at,
                Some(msg),
            );
            emit_data_changed(app, Some(account_id), false, false, true);
            Err(e)
        }
    }
}

/// Syncs every account that isn't waiting for a reconnect, in parallel. Errors are reported per
/// account through status events; this only fails when every attempted account failed.
pub async fn sync_all(app: &AppHandle) -> AppResult<()> {
    let state = app.state::<AppState>();
    if state.oauth.is_none() {
        return Ok(());
    }
    let accounts = state.db.list_accounts()?;
    let mut set = JoinSet::new();
    for a in accounts
        .into_iter()
        .filter(|a| a.status != AccountStatus::NeedsReauth)
    {
        let app = app.clone();
        set.spawn(async move { sync_account(&app, &a.id).await });
    }
    let (mut attempted, mut first_err) = (0usize, None);
    let mut ok = 0usize;
    while let Some(joined) = set.join_next().await {
        attempted += 1;
        match joined {
            Ok(Ok(())) => ok += 1,
            Ok(Err(e)) => {
                first_err.get_or_insert(e);
            }
            Err(e) => log::error!("sync task panicked: {e}"),
        }
    }
    match first_err {
        Some(e) if ok == 0 && attempted > 0 => Err(e),
        _ => Ok(()),
    }
}

/// Fire-and-forget sync of one account.
pub fn spawn_account_sync(app: &AppHandle, account_id: String) {
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        if let Err(e) = sync_account(&app, &account_id).await {
            log::debug!("background sync of {account_id} ended with: {e}");
        }
    });
}

/// Wakes the background loop: syncs all accounts now and restarts the interval.
pub fn trigger_sync(app: &AppHandle) {
    if let Some(state) = app.try_state::<AppState>() {
        state.sync.trigger.notify_one();
    }
}

// ---------------------------------------------------------------------------------------------
// On-demand ranges (outside the synced window)
// ---------------------------------------------------------------------------------------------

/// Fetches [start_ts, end_ts) of a calendar into the cache. Returns false when a user write landed during
/// the fetch (the snapshot was dropped and the range stays "not fetched").
async fn fetch_range(
    app: &AppHandle,
    cal: &Calendar,
    start_ts: i64,
    end_ts: i64,
) -> AppResult<bool> {
    let state = app.state::<AppState>();
    let generation = state.sync.write_generation(&cal.id);
    let query = EventsQuery {
        time_min: Some(ts_utc(start_ts)),
        time_max: Some(ts_utc(end_ts)),
        updated_min: None,
        show_deleted: false,
        single_events: true,
    };
    let items = state
        .google
        .events_list(&cal.account_id, &cal.google_id, &query)
        .await?;
    let live: Vec<GEvent> = items.into_iter().filter(|g| !g.is_cancelled()).collect();
    let series = resolve_series(&state, cal, &live, false).await?;
    let defaults = state.db.calendar_default_reminders(&cal.id)?;
    let events = map_all(cal, &defaults, &live, &series);
    let applied =
        state
            .db
            .replace_events_in_range_if(&cal.id, start_ts, end_ts, &events, || {
                state.sync.write_generation(&cal.id) == generation
            })?;
    if applied {
        state.sync.record_range(&cal.id, start_ts, end_ts, true);
    }
    Ok(applied)
}

/// What `ensure_range_cached` did.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct RangeFetchOutcome {
    /// At least one calendar's range was fetched into the cache.
    pub fetched: bool,
    /// Another caller was answered from the cache while this fetch ran (it should be told when done).
    pub others_waiting: bool,
}

/// Makes sure [start_ts, end_ts) is cached for every visible calendar: ranges outside a calendar's
/// synced window (or calendars not synced yet) are fetched from Google first. Ranges another call is
/// already fetching are not fetched twice. Failures are logged and the cache is served as-is.
pub async fn ensure_range_cached(app: &AppHandle, start_ts: i64, end_ts: i64) -> RangeFetchOutcome {
    let mut outcome = RangeFetchOutcome::default();
    let state = app.state::<AppState>();
    if state.oauth.is_none() || end_ts <= start_ts {
        return outcome;
    }
    let (calendars, accounts) = match (state.db.list_calendars(), state.db.list_accounts()) {
        (Ok(c), Ok(a)) => (c, a),
        (Err(e), _) | (_, Err(e)) => {
            log::warn!("ensure_range_cached: {e}");
            return outcome;
        }
    };
    let reauth: HashSet<String> = accounts
        .into_iter()
        .filter(|a| a.status == AccountStatus::NeedsReauth)
        .map(|a| a.id)
        .collect();

    let mut set = JoinSet::new();
    let mut tokens = Vec::new();
    for cal in calendars
        .into_iter()
        .filter(|c| c.visible && !reauth.contains(&c.account_id))
    {
        let covered = state
            .db
            .get_sync_state(&cal.id)
            .ok()
            .flatten()
            .is_some_and(|s| s.window_start <= start_ts && end_ts <= s.window_end);
        if covered || state.sync.range_status(&cal.id, start_ts, end_ts) != RangeStatus::Needed {
            continue;
        }
        tokens.push((
            cal.id.clone(),
            state.sync.begin_fetch(&cal.id, start_ts, end_ts),
        ));
        let app = app.clone();
        set.spawn(async move {
            let r = fetch_range(&app, &cal, start_ts, end_ts).await;
            (cal.id, r)
        });
    }
    while let Some(joined) = set.join_next().await {
        match joined {
            Ok((_, Ok(applied))) => outcome.fetched |= applied,
            Ok((cal_id, Err(e))) => {
                log::warn!("on-demand fetch for calendar {cal_id} failed: {e}");
                state.sync.record_range(&cal_id, start_ts, end_ts, false);
                handle_api_error(app, &e);
            }
            Err(e) => log::error!("on-demand fetch task panicked: {e}"),
        }
    }
    for (cal_id, token) in tokens {
        outcome.others_waiting |= state.sync.end_fetch(&cal_id, token);
    }
    outcome
}

// ---------------------------------------------------------------------------------------------
// Background loop
// ---------------------------------------------------------------------------------------------

fn interval_from(settings: &Settings) -> Duration {
    let m = settings
        .sync_interval_minutes
        .clamp(MIN_INTERVAL_MINUTES, MAX_INTERVAL_MINUTES);
    Duration::from_secs(u64::from(m) * 60)
}

/// Spawns the periodic background sync loop (interval from Settings.sync_interval_minutes, re-read
/// every round). `trigger_sync` wakes it early. The first run happens shortly after startup.
pub fn start_background_sync(app: AppHandle) {
    tauri::async_runtime::spawn(async move {
        let Some(state) = app.try_state::<AppState>() else {
            log::error!("background sync not started: app state missing");
            return;
        };
        tokio::select! {
            _ = tokio::time::sleep(STARTUP_DELAY) => {}
            _ = state.sync.trigger.notified() => {}
        }
        loop {
            if let Err(e) = sync_all(&app).await {
                log::info!("background sync round finished with errors: {e}");
            }
            let wait = match state.db.get_settings() {
                Ok(s) => interval_from(&s),
                Err(e) => {
                    log::warn!("couldn't read settings: {e}");
                    interval_from(&Settings::default())
                }
            };
            tokio::select! {
                _ = tokio::time::sleep(wait) => {}
                _ = state.sync.trigger.notified() => log::debug!("sync triggered"),
            }
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    fn d(y: i32, m: u32, day: u32) -> NaiveDate {
        NaiveDate::from_ymd_opt(y, m, day).unwrap()
    }

    #[test]
    fn keychain_and_connectivity_errors_stop_an_account_run() {
        assert!(is_fatal(&AppError::Keychain("denied".into())));
        assert!(is_fatal(&AppError::ReauthRequired("a".into())));
        assert!(is_fatal(&AppError::Network("offline".into())));
        assert!(!is_fatal(&AppError::NotFound("calendar".into())));
        assert!(!is_fatal(&AppError::Google {
            status: 403,
            message: "forbidden".into()
        }));
    }

    #[test]
    fn window_spans_three_months_back_and_thirteen_ahead() {
        assert_eq!(
            sync_window_dates(d(2026, 12, 1)),
            (d(2026, 9, 1), d(2028, 1, 1))
        );
        assert_eq!(
            sync_window_dates(d(2026, 12, 31)),
            (d(2026, 9, 1), d(2028, 1, 1))
        );
        assert_eq!(
            sync_window_dates(d(2027, 1, 15)),
            (d(2026, 10, 1), d(2028, 2, 1))
        );
        assert_eq!(
            sync_window_dates(d(2026, 2, 28)),
            (d(2025, 11, 1), d(2027, 3, 1))
        );
        assert_eq!(
            sync_window_dates(d(2026, 3, 1)),
            (d(2025, 12, 1), d(2027, 4, 1))
        );
    }

    #[test]
    fn current_window_is_ordered_local_midnights() {
        let w = Window::current();
        assert!(w.start_ts < w.end_ts);
        assert!(w.start_utc() < Utc::now() && Utc::now() < w.end_utc());
        let start_local = Local.timestamp_opt(w.start_ts, 0).unwrap();
        assert_eq!(start_local.format("%d %H:%M").to_string(), "01 00:00");
    }

    #[test]
    fn coordinator_ranges_and_locks() {
        let c = SyncCoordinator::default();
        assert!(!c.range_recently_fetched("cal", 0, 10));
        c.record_range("cal", 0, 100, true);
        c.record_range("failed", 0, 100, false);
        assert!(
            c.range_recently_fetched("failed", 10, 20),
            "failures are cached briefly too"
        );
        assert!(c.range_recently_fetched("cal", 10, 20));
        assert!(!c.range_recently_fetched("cal", 50, 150));
        assert!(!c.range_recently_fetched("other", 10, 20));
        c.invalidate_ranges("cal");
        assert!(!c.range_recently_fetched("cal", 10, 20));

        let a = c.account_lock("acc");
        let b = c.account_lock("acc");
        assert!(Arc::ptr_eq(&a, &b));
        c.forget_account("acc", &[]);
        assert!(!Arc::ptr_eq(&a, &c.account_lock("acc")));
    }

    #[test]
    fn local_writes_invalidate_snapshots_and_ranges() {
        let c = SyncCoordinator::default();
        assert_eq!(c.write_generation("cal"), 0);
        c.record_range("cal", 0, 100, true);
        let before = c.write_generation("cal");
        c.note_local_write("cal");
        assert_ne!(
            c.write_generation("cal"),
            before,
            "a snapshot listed before the write is stale"
        );
        assert_eq!(c.write_generation("other"), 0);
        assert!(!c.range_recently_fetched("cal", 10, 20));
    }

    #[test]
    fn in_flight_ranges_are_not_fetched_twice() {
        let c = SyncCoordinator::default();
        assert_eq!(c.range_status("cal", 0, 100), RangeStatus::Needed);
        let t = c.begin_fetch("cal", 0, 100);
        assert_eq!(c.range_status("cal", 10, 20), RangeStatus::InFlight);
        assert_eq!(c.range_status("cal", 50, 150), RangeStatus::Needed);
        assert!(c.end_fetch("cal", t), "a skipped caller is reported");
        c.record_range("cal", 0, 100, true);
        assert_eq!(c.range_status("cal", 10, 20), RangeStatus::Fresh);
        let t2 = c.begin_fetch("cal", 200, 300);
        assert!(!c.end_fetch("cal", t2));
        assert!(!c.end_fetch("cal", t2), "ending twice is harmless");
    }

    #[test]
    fn window_overlap_matches_cache_rule() {
        let w = Window {
            start_ts: 1_000,
            end_ts: 2_000,
        };
        let ev = |s: i64, e: i64| CalendarEvent {
            id: "c:e".into(),
            calendar_id: "c".into(),
            account_id: "a".into(),
            google_id: "e".into(),
            title: "e".into(),
            description: None,
            location: None,
            start: ts_utc(s).to_rfc3339(),
            end: ts_utc(e).to_rfc3339(),
            all_day: false,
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
        };
        assert!(overlaps_window(&ev(1_500, 1_600), w));
        assert!(overlaps_window(&ev(500, 1_001), w));
        assert!(!overlaps_window(&ev(500, 1_000), w));
        assert!(
            !overlaps_window(&ev(2_000, 2_100), w),
            "moved out of the window"
        );
        assert!(overlaps_window(&ev(1_000, 1_000), w));
    }

    #[test]
    fn interval_is_clamped() {
        let mut s = Settings::default();
        assert_eq!(interval_from(&s), Duration::from_secs(300));
        s.sync_interval_minutes = 0;
        assert_eq!(interval_from(&s), Duration::from_secs(60));
        s.sync_interval_minutes = 100_000;
        assert_eq!(interval_from(&s), Duration::from_secs(86_400));
    }
}
