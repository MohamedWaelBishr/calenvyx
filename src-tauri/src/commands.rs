//! Tauri commands = the frontend API (mirrored in src/lib/api.ts). OWNER: data/sync agent.
//! Argument names are camelCase on the JS side (Tauri converts), e.g. invoke("list_events", { start, end }).
//! All commands are async (run on the tokio runtime, never the main thread). Blocking work (Keychain) goes
//! through spawn_blocking; SQLite calls are short and never hold the connection across an `.await`.
use crate::db;
use crate::error::{AppError, AppResult};
use crate::google::{self, EventContext, GEvent};
use crate::keychain;
use crate::models::*;
use crate::oauth::{self, SignInOutcome};
use crate::state::AppState;
use crate::sync::{self, NewCalendarVisibility};
use chrono::Utc;
use serde_json::{json, Value};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::Duration;
use tauri::{AppHandle, State};
use tauri_plugin_opener::OpenerExt;

/// Account chip colors, assigned in connection order (first unused wins).
const ACCOUNT_COLORS: [&str; 6] = [
    "#3B6FE0", "#E39B0E", "#EF6A2E", "#7C4DEB", "#14A38B", "#E5486B",
];
/// How far past the window we expand a newly created/edited series when caching its instances.
const SERIES_HORIZON_DAYS: i64 = 366;

// ---------------------------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------------------------

fn pick_account_color(existing: &[Account]) -> String {
    ACCOUNT_COLORS
        .iter()
        .find(|c| !existing.iter().any(|a| a.color.eq_ignore_ascii_case(c)))
        .unwrap_or(&ACCOUNT_COLORS[existing.len() % ACCOUNT_COLORS.len()])
        .to_string()
}

fn cancel_slot(state: &AppState) -> std::sync::MutexGuard<'_, Option<oauth::CancelHandle>> {
    state
        .sign_in_cancel
        .lock()
        .unwrap_or_else(|p| p.into_inner())
}

/// Routes Google errors through the sync engine (ReauthRequired → account needs_reauth).
fn track<T>(app: &AppHandle, r: AppResult<T>) -> AppResult<T> {
    if let Err(e) = &r {
        sync::handle_api_error(app, e);
    }
    r
}

async fn blocking<T: Send + 'static>(
    f: impl FnOnce() -> AppResult<T> + Send + 'static,
) -> AppResult<T> {
    tokio::task::spawn_blocking(f)
        .await
        .map_err(|e| AppError::Other(format!("background task failed: {e}")))?
}

fn writable_calendar(state: &AppState, calendar_id: &str) -> AppResult<Calendar> {
    let cal = state.db.require_calendar(calendar_id)?;
    if !cal.access_role.can_write() {
        return Err(AppError::ReadOnly);
    }
    Ok(cal)
}

/// How long list_events waits for an on-demand Google fetch before answering from the cache. The fetch
/// keeps running and announces its result with a data-changed event.
const LIST_EVENTS_FETCH_WAIT: Duration = Duration::from_secs(8);

const CHANGED_ELSEWHERE: &str =
    "This event was changed in Google Calendar while you were saving. It has been refreshed — please try again.";

/// Maps Google's 412 (If-Match etag mismatch) to a readable error and refreshes the account.
fn precondition_failed<T>(app: &AppHandle, account_id: &str, r: AppResult<T>) -> AppResult<T> {
    match r {
        Err(AppError::Google { status: 412, .. }) => {
            sync::spawn_account_sync(app, account_id.to_string());
            Err(AppError::Other(CHANGED_ELSEWHERE.into()))
        }
        other => track(app, other),
    }
}

/// PATCHes `google_id` in `cal` with what `draft` changes relative to `base` (or the cached `current`).
/// A guest-list change is applied onto the live attendee list (fetched first) and sent with the live
/// etag, so concurrent changes are never overwritten. Returns None when there is nothing to send.
async fn patch_event(
    app: &AppHandle,
    state: &AppState,
    cal: &Calendar,
    google_id: &str,
    current: &CalendarEvent,
    draft: &EventDraft,
    base: Option<&EventDraft>,
) -> AppResult<Option<GEvent>> {
    let mut patch = google::draft_to_patch_body(draft, current, base, cal.time_zone.as_deref())?;
    if patch.is_empty() {
        return Ok(None);
    }
    let mut etag = None;
    if let Some(change) = &patch.guests {
        let raw = track(
            app,
            state
                .google
                .events_get_raw(&cal.account_id, &cal.google_id, google_id)
                .await,
        )?;
        let attendees = google::apply_guest_change(&raw, change)?;
        if let Some(obj) = patch.body.as_object_mut() {
            obj.insert("attendees".into(), attendees);
        }
        etag = raw.get("etag").and_then(Value::as_str).map(str::to_string);
    }
    let notify = !current.attendees.is_empty() || patch.guests.is_some();
    let r = state
        .google
        .events_patch(
            &cal.account_id,
            &cal.google_id,
            google_id,
            &patch.body,
            patch.conference,
            notify,
            etag.as_deref(),
        )
        .await;
    precondition_failed(app, &cal.account_id, r).map(Some)
}

/// Maps a Google write result into the cache and returns what the frontend should show.
/// A series master (event with RRULEs) is expanded: its instances replace any cached ones and the
/// first instance is returned; anything else is upserted as-is.
async fn store_result(
    app: &AppHandle,
    state: &AppState,
    cal: &Calendar,
    g: GEvent,
) -> AppResult<CalendarEvent> {
    let defaults = state.db.calendar_default_reminders(&cal.id)?;
    let ctx = EventContext {
        calendar_id: &cal.id,
        account_id: &cal.account_id,
        default_reminders: &defaults,
    };
    // The Google write is done: make any sync snapshot taken before it stale before touching the cache.
    state.sync.note_local_write(&cal.id);

    let is_master =
        g.recurring_event_id.is_none() && g.recurrence.as_ref().is_some_and(|r| !r.is_empty());
    if !is_master {
        let series = match &g.recurring_event_id {
            Some(rid) => state.db.get_series(&cal.id, rid)?,
            None => None,
        };
        let ev = google::map_event(&g, &ctx, series.as_deref())?;
        if ev.status == EventStatus::Cancelled {
            state.db.delete_event(&ev.id)?;
        } else {
            state.db.upsert_event(&ev)?;
        }
        return Ok(ev);
    }

    let recurrence = g.recurrence.clone().unwrap_or_default();
    state.db.put_series(&cal.id, &g.id, &recurrence)?;
    let master = google::map_event(&g, &ctx, None)?;
    let master_start = db::event_time_ts(&master.start, master.all_day)?;
    let window = sync::Window::current();
    let tmin = window.start_ts.min(master_start);
    let tmax = window
        .end_ts
        .max(master_start + SERIES_HORIZON_DAYS * 86_400);
    let ts = |t: i64| chrono::DateTime::<Utc>::from_timestamp(t, 0).unwrap_or_else(Utc::now);
    let instances = state
        .google
        .events_instances(&cal.account_id, &cal.google_id, &g.id, ts(tmin), ts(tmax))
        .await;
    match instances {
        Ok(items) => {
            let mapped: Vec<CalendarEvent> = items
                .iter()
                .filter(|i| !i.is_cancelled())
                .filter_map(|i| google::map_event(i, &ctx, Some(&recurrence)).ok())
                .collect();
            state.db.delete_series_events(&cal.id, &g.id)?;
            state.db.apply_event_changes(&cal.id, &mapped, &[])?;
            let first = mapped
                .iter()
                .filter_map(|e| db::event_time_ts(&e.start, e.all_day).ok().map(|t| (t, e)))
                .min_by_key(|(t, _)| *t)
                .map(|(_, e)| e.clone());
            Ok(first.unwrap_or(master))
        }
        Err(e) => {
            // The write succeeded at Google; don't fail the command — let a sync fill the cache.
            log::warn!("couldn't expand series {} after write: {e}", g.id);
            sync::handle_api_error(app, &e);
            state.db.delete_series_events(&cal.id, &g.id)?;
            sync::spawn_account_sync(app, cal.account_id.clone());
            Ok(master)
        }
    }
}

// ---------------------------------------------------------------------------------------------
// App / accounts
// ---------------------------------------------------------------------------------------------

#[tauri::command]
pub async fn get_app_status(state: State<'_, AppState>) -> AppResult<AppStatus> {
    Ok(AppStatus {
        has_credentials: state.oauth.is_some(),
        account_count: state.db.account_count()?,
        version: env!("CARGO_PKG_VERSION").to_string(),
    })
}

#[tauri::command]
pub async fn list_accounts(state: State<'_, AppState>) -> AppResult<Vec<Account>> {
    state.db.list_accounts()
}

/// Starts OAuth, opens the browser, returns the auth URL (for "Copy link" / "Open browser again").
#[tauri::command]
pub async fn begin_sign_in(
    app: tauri::AppHandle,
    state: State<'_, AppState>,
    login_hint: Option<String>,
) -> AppResult<SignInStarted> {
    let cfg = state.oauth.clone().ok_or(AppError::MissingCredentials)?;
    let mut pending = state.pending_sign_in.lock().await;
    state.sign_in_seq.fetch_add(1, Ordering::SeqCst);
    // Replace any previous flow (pending or already being awaited).
    if let Some(handle) = cancel_slot(&state).take() {
        handle.cancel();
    }
    pending.take();

    let flow = oauth::SignInFlow::begin_hinted(cfg, state.http.clone(), login_hint).await?;
    let auth_url = flow.auth_url.clone();
    *cancel_slot(&state) = Some(flow.cancel_handle());
    *pending = Some(flow);
    drop(pending);

    if let Err(e) = app.opener().open_url(auth_url.as_str(), None::<&str>) {
        log::warn!("couldn't open the browser for sign-in: {e}");
    }
    Ok(SignInStarted { auth_url })
}

/// Waits for the pending sign-in to finish, persists account + Keychain token, fetches calendars
/// (new calendars default: primary + owned visible, others hidden), kicks off an initial sync.
#[tauri::command]
pub async fn await_sign_in(
    app: tauri::AppHandle,
    state: State<'_, AppState>,
) -> AppResult<SignInResult> {
    let (flow, seq) = {
        let mut pending = state.pending_sign_in.lock().await;
        (pending.take(), state.sign_in_seq.load(Ordering::SeqCst))
    };
    // No flow: it was cancelled (or never started) — report it like a cancellation.
    let flow = flow.ok_or(AppError::Cancelled)?;
    let outcome = flow.wait().await;
    if state.sign_in_seq.load(Ordering::SeqCst) == seq {
        cancel_slot(&state).take();
    }
    complete_sign_in(&app, &state, outcome?, seq).await
}

/// Whether the sign-in started under `seq` is still wanted (not cancelled or replaced since).
fn sign_in_current(state: &AppState, seq: u64) -> bool {
    state.sign_in_seq.load(Ordering::SeqCst) == seq
}

/// Best-effort undo of a NEW account's grant: drops the Keychain item (when it was saved) and revokes the
/// fresh refresh token at Google, so no orphaned grant is left behind. Never used on reconnect: revoking
/// would also kill the token the existing account keeps using.
async fn discard_new_grant(state: &AppState, account_id: &str, saved: bool, refresh_token: &str) {
    if saved {
        let kid = account_id.to_string();
        if let Err(e) = blocking(move || keychain::delete_refresh_token(&kid)).await {
            log::warn!("couldn't roll back Keychain item: {e}");
        }
    }
    oauth::revoke_token(&state.http, refresh_token).await;
}

async fn complete_sign_in(
    app: &AppHandle,
    state: &AppState,
    o: SignInOutcome,
    seq: u64,
) -> AppResult<SignInResult> {
    if o.google_sub.trim().is_empty() {
        return Err(AppError::OAuth("Google didn't return an account id".into()));
    }
    if o.refresh_token.trim().is_empty() {
        return Err(AppError::OAuth(
            "Google didn't return a refresh token".into(),
        ));
    }
    let existing = state.db.find_account_by_sub(&o.google_sub)?;
    let reconnected = existing.is_some();
    let account_id = match existing {
        Some(a) => {
            // Cancelled meanwhile: keep the stored token (the new grant isn't revoked — that would also
            // invalidate the token the account already uses).
            if !sign_in_current(state, seq) {
                log::info!("sign-in was cancelled before reconnecting account {}", a.id);
                return Err(AppError::Cancelled);
            }
            // Keychain first: if it fails, the stored account is left untouched.
            let (id, rt) = (a.id.clone(), o.refresh_token.clone());
            blocking(move || keychain::save_refresh_token(&id, &rt)).await?;
            state.db.update_account_profile(
                &a.id,
                &o.email,
                o.name.as_deref(),
                o.picture_url.as_deref(),
                o.hosted_domain.as_deref(),
                &o.granted_scopes,
            )?;
            log::info!("reconnected account {}", a.id);
            a.id
        }
        None => {
            let id = uuid::Uuid::new_v4().to_string();
            if !sign_in_current(state, seq) {
                log::info!(
                    "sign-in was cancelled before saving the new account; revoking its grant"
                );
                discard_new_grant(state, &id, false, &o.refresh_token).await;
                return Err(AppError::Cancelled);
            }
            let color = match state.db.list_accounts() {
                Ok(accounts) => pick_account_color(&accounts),
                Err(e) => {
                    discard_new_grant(state, &id, false, &o.refresh_token).await;
                    return Err(e);
                }
            };
            let (kid, rt) = (id.clone(), o.refresh_token.clone());
            if let Err(e) = blocking(move || keychain::save_refresh_token(&kid, &rt)).await {
                discard_new_grant(state, &id, false, &o.refresh_token).await;
                return Err(e);
            }
            // The Keychain save can block on a system prompt: re-check before committing the account.
            if !sign_in_current(state, seq) {
                log::info!(
                    "sign-in was cancelled while saving the new account; revoking its grant"
                );
                discard_new_grant(state, &id, true, &o.refresh_token).await;
                return Err(AppError::Cancelled);
            }
            let account = Account {
                id: id.clone(),
                email: o.email.clone(),
                name: o.name.clone(),
                picture_url: o.picture_url.clone(),
                color,
                status: AccountStatus::Active,
                last_synced_at: None,
                connected_at: Utc::now(),
                hosted_domain: o.hosted_domain.clone(),
                last_error: None,
                granted_scopes: o.granted_scopes.clone(),
            };
            if let Err(e) = state.db.insert_account(&account, &o.google_sub) {
                discard_new_grant(state, &id, true, &o.refresh_token).await;
                return Err(e);
            }
            log::info!("connected new account {id}");
            id
        }
    };
    state
        .tokens
        .seed(&account_id, o.access_token, o.access_expires_at)
        .await;

    if let Err(e) =
        sync::refresh_calendar_list(state, &account_id, NewCalendarVisibility::SignInDefaults).await
    {
        // Not fatal: the first sync imports calendars with the same defaults (account has none yet).
        log::warn!("couldn't fetch calendars after sign-in: {e}");
        sync::handle_api_error(app, &e);
    }
    let account = state
        .db
        .get_account(&account_id)?
        .ok_or_else(|| AppError::NotFound("account".into()))?;
    let calendars = state.db.list_account_calendars(&account_id)?;

    sync::spawn_account_sync(app, account_id.clone());
    sync::emit_data_changed(app, Some(&account_id), true, true, true);
    Ok(SignInResult {
        account,
        calendars,
        reconnected,
    })
}

#[tauri::command]
pub async fn cancel_sign_in(state: State<'_, AppState>) -> AppResult<()> {
    // Bumping the sequence tells a sign-in that is already past the browser step (saving the account)
    // to stop and give the grant back.
    state.sign_in_seq.fetch_add(1, Ordering::SeqCst);
    if let Some(handle) = cancel_slot(&state).take() {
        handle.cancel();
    }
    state.pending_sign_in.lock().await.take();
    Ok(())
}

/// Removes local data + Keychain item and revokes the token. Nothing is deleted at Google.
#[tauri::command]
pub async fn remove_account(
    app: tauri::AppHandle,
    state: State<'_, AppState>,
    account_id: String,
) -> AppResult<()> {
    if state.db.get_account(&account_id)?.is_none() {
        return Err(AppError::NotFound("account".into()));
    }
    let calendar_ids: Vec<String> = state
        .db
        .list_account_calendars(&account_id)?
        .into_iter()
        .map(|c| c.id)
        .collect();
    if let Err(e) = state.tokens.forget(&account_id).await {
        // Still remove local data; a leftover Keychain item is harmless and overwritten on reconnect.
        log::warn!("couldn't fully forget credentials of {account_id}: {e}");
    }
    state.db.delete_account(&account_id)?;
    state.sync.forget_account(&account_id, &calendar_ids);

    let mut settings = state.db.get_settings()?;
    if settings
        .default_calendar_id
        .as_ref()
        .is_some_and(|id| calendar_ids.contains(id))
    {
        settings.default_calendar_id = None;
        state.db.put_settings(&settings)?;
    }
    log::info!("removed account {account_id}");
    sync::emit_data_changed(&app, Some(&account_id), true, true, true);
    Ok(())
}

// ---------------------------------------------------------------------------------------------
// Calendars
// ---------------------------------------------------------------------------------------------

#[tauri::command]
pub async fn list_calendars(state: State<'_, AppState>) -> AppResult<Vec<Calendar>> {
    state.db.list_calendars()
}

#[tauri::command]
pub async fn update_calendar(
    app: tauri::AppHandle,
    state: State<'_, AppState>,
    calendar_id: String,
    patch: CalendarPatch,
) -> AppResult<Calendar> {
    let before = state.db.require_calendar(&calendar_id)?;
    let mut patch = patch;
    if let Some(c) = patch.color.as_deref() {
        patch.color = Some(if c.trim().is_empty() {
            String::new() // clears the override → back to Google's color
        } else {
            google::normalize_hex(c)
                .ok_or_else(|| AppError::Invalid(format!("\"{c}\" isn't a hex color")))?
        });
    }
    let after = state.db.update_calendar(&calendar_id, &patch)?;
    if !before.visible && after.visible {
        sync::spawn_account_sync(&app, after.account_id.clone());
    }
    Ok(after)
}

// ---------------------------------------------------------------------------------------------
// Events
// ---------------------------------------------------------------------------------------------

/// Events of VISIBLE calendars overlapping [start, end) (RFC3339). Served from cache; if the range is
/// outside the synced window it is fetched from Google first.
#[tauri::command]
pub async fn list_events(
    app: tauri::AppHandle,
    state: State<'_, AppState>,
    start: String,
    end: String,
) -> AppResult<Vec<CalendarEvent>> {
    let s = db::parse_range_bound(&start)?;
    let e = db::parse_range_bound(&end)?;
    if e < s {
        return Err(AppError::Invalid("range end is before its start".into()));
    }
    if e == s {
        return Ok(Vec::new());
    }
    // Ranges outside the synced window are fetched from Google, but a slow network must not keep the
    // view empty: wait a little, then answer from the cache and let the fetch finish in the background.
    let gave_up = Arc::new(AtomicBool::new(false));
    let (app2, flag) = (app.clone(), gave_up.clone());
    let fetch = tauri::async_runtime::spawn(async move {
        let outcome = sync::ensure_range_cached(&app2, s, e).await;
        // swap: whoever comes second knows the other side is done (no lost wake-up).
        let caller_left = flag.swap(true, Ordering::SeqCst);
        if outcome.fetched && (caller_left || outcome.others_waiting) {
            sync::emit_data_changed(&app2, None, false, true, false);
        }
    });
    // Fetch failures (offline, Google errors) are logged inside ensure_range_cached; either way the
    // answer below comes from the cache and is Ok.
    match tokio::time::timeout(LIST_EVENTS_FETCH_WAIT, fetch).await {
        Ok(Ok(())) => {}
        Ok(Err(join_err)) => log::warn!("on-demand range fetch task failed: {join_err}"),
        Err(_) => {
            gave_up.swap(true, Ordering::SeqCst);
            log::info!(
                "on-demand range fetch is taking over {}s; serving the cache, it finishes in the background",
                LIST_EVENTS_FETCH_WAIT.as_secs()
            );
        }
    }
    state.db.list_events(s, e)
}

#[tauri::command]
pub async fn get_event(state: State<'_, AppState>, event_id: String) -> AppResult<CalendarEvent> {
    state.db.require_event(&event_id)
}

#[tauri::command]
pub async fn create_event(
    app: tauri::AppHandle,
    state: State<'_, AppState>,
    draft: EventDraft,
) -> AppResult<CalendarEvent> {
    let cal = writable_calendar(&state, &draft.calendar_id)?;
    let body = google::draft_to_insert_body(&draft, cal.time_zone.as_deref())?;
    let has_guests = body.get("attendees").is_some();
    let created = track(
        &app,
        state
            .google
            .events_insert(
                &cal.account_id,
                &cal.google_id,
                &body,
                draft.add_meet,
                has_guests,
            )
            .await,
    )?;
    let ev = store_result(&app, &state, &cal, created).await?;
    sync::emit_data_changed(&app, Some(&cal.account_id), false, true, false);
    Ok(ev)
}

/// If draft.calendar_id differs from the event's calendar, the event is MOVED (events.move) first
/// (same account) or re-created + deleted (cross-account).
/// `base` (optional) is the draft as the editor originally built it: only fields that differ from it are
/// sent, so an editor opened before a remote change doesn't revert that change (guests included).
#[tauri::command]
pub async fn update_event(
    app: tauri::AppHandle,
    state: State<'_, AppState>,
    event_id: String,
    draft: EventDraft,
    base: Option<EventDraft>,
) -> AppResult<CalendarEvent> {
    let existing = state.db.require_event(&event_id)?;
    let source = writable_calendar(&state, &existing.calendar_id)?;
    let target = if draft.calendar_id == source.id {
        source.clone()
    } else {
        writable_calendar(&state, &draft.calendar_id)?
    };
    google::validate_draft_times(&draft)?;
    let base = base.as_ref();

    let result: GEvent = if target.id == source.id {
        match patch_event(
            &app,
            &state,
            &source,
            &existing.google_id,
            &existing,
            &draft,
            base,
        )
        .await?
        {
            Some(updated) => updated,
            None => return Ok(existing), // nothing to change
        }
    } else {
        if existing.recurring_event_id.is_some() {
            return Err(AppError::Invalid(
                "A single occurrence of a recurring event can't be moved to another calendar."
                    .into(),
            ));
        }
        if target.account_id == source.account_id {
            let moved = track(
                &app,
                state
                    .google
                    .events_move(
                        &source.account_id,
                        &source.google_id,
                        &existing.google_id,
                        &target.google_id,
                    )
                    .await,
            )?;
            state.sync.note_local_write(&source.id);
            state.db.delete_event(&existing.id)?;
            let defaults = state.db.calendar_default_reminders(&target.id)?;
            let ctx = EventContext {
                calendar_id: &target.id,
                account_id: &target.account_id,
                default_reminders: &defaults,
            };
            let moved_ev = google::map_event(&moved, &ctx, None)?;
            match patch_event(&app, &state, &target, &moved.id, &moved_ev, &draft, base).await {
                Ok(Some(updated)) => updated,
                Ok(None) => moved,
                Err(e) => {
                    // The move itself succeeded: keep the cache in line with Google before reporting.
                    store_result(&app, &state, &target, moved).await?;
                    sync::emit_data_changed(&app, Some(&target.account_id), false, true, false);
                    return Err(e);
                }
            }
        } else {
            // Different Google account: re-create in the target, then delete the original.
            let body = google::draft_to_insert_body(&draft, target.time_zone.as_deref())?;
            let has_guests = body.get("attendees").is_some();
            let add_meet = draft.add_meet || existing.meet_url.is_some();
            let inserted = track(
                &app,
                state
                    .google
                    .events_insert(
                        &target.account_id,
                        &target.google_id,
                        &body,
                        add_meet,
                        has_guests,
                    )
                    .await,
            )?;
            match state
                .google
                .events_delete(&source.account_id, &source.google_id, &existing.google_id)
                .await
            {
                Ok(()) | Err(AppError::NotFound(_)) => {}
                Err(e) => {
                    sync::handle_api_error(&app, &e);
                    store_result(&app, &state, &target, inserted).await?;
                    sync::emit_data_changed(&app, None, false, true, false);
                    return Err(AppError::Other(format!(
                        "The event was copied to “{}” but couldn't be removed from “{}”: {e}",
                        target.name, source.name
                    )));
                }
            }
            state.sync.note_local_write(&source.id);
            state.db.delete_event(&existing.id)?;
            inserted
        }
    };

    let ev = store_result(&app, &state, &target, result).await?;
    let account = if source.account_id == target.account_id {
        Some(target.account_id.as_str())
    } else {
        None
    };
    sync::emit_data_changed(&app, account, false, true, false);
    Ok(ev)
}

#[tauri::command]
pub async fn delete_event(
    app: tauri::AppHandle,
    state: State<'_, AppState>,
    event_id: String,
) -> AppResult<()> {
    let existing = state.db.require_event(&event_id)?;
    let cal = writable_calendar(&state, &existing.calendar_id)?;
    match state
        .google
        .events_delete(&cal.account_id, &cal.google_id, &existing.google_id)
        .await
    {
        Ok(()) | Err(AppError::NotFound(_)) => {}
        Err(e) => return track(&app, Err(e)),
    }
    state.sync.note_local_write(&cal.id);
    state.db.delete_event(&existing.id)?;
    sync::emit_data_changed(&app, Some(&cal.account_id), false, true, false);
    Ok(())
}

#[tauri::command]
pub async fn respond_to_event(
    app: tauri::AppHandle,
    state: State<'_, AppState>,
    event_id: String,
    response: ResponseStatus,
) -> AppResult<CalendarEvent> {
    let existing = state.db.require_event(&event_id)?;
    let cal = state.db.require_calendar(&existing.calendar_id)?;
    let account_email = state
        .db
        .get_account(&cal.account_id)?
        .map(|a| a.email.to_ascii_lowercase());

    let mut raw = track(
        &app,
        state
            .google
            .events_get_raw(&cal.account_id, &cal.google_id, &existing.google_id)
            .await,
    )?;
    let not_guest = || AppError::Invalid("You're not a guest of this event.".into());
    let attendees = raw
        .get_mut("attendees")
        .and_then(Value::as_array_mut)
        .ok_or_else(not_guest)?;
    let email_of = |a: &Value| {
        a.get("email")
            .and_then(Value::as_str)
            .map(str::to_ascii_lowercase)
    };
    let idx = attendees
        .iter()
        .position(|a| a.get("self").and_then(Value::as_bool) == Some(true))
        .or_else(|| {
            let cal_email = cal.google_id.to_ascii_lowercase();
            attendees.iter().position(|a| {
                email_of(a).is_some_and(|e| Some(&e) == account_email.as_ref() || e == cal_email)
            })
        })
        .ok_or_else(not_guest)?;
    attendees[idx]["responseStatus"] = json!(google::response_status_str(response));
    let body = json!({ "attendees": attendees.clone() });
    let etag = raw.get("etag").and_then(Value::as_str).map(str::to_string);

    // sendUpdates=all: Google sends the reply ("Accepted: …") to the organizer, like its own RSVP does.
    // If-Match: a guest-list change made between the read above and this write is never overwritten.
    let r = state
        .google
        .events_patch(
            &cal.account_id,
            &cal.google_id,
            &existing.google_id,
            &body,
            false,
            true,
            etag.as_deref(),
        )
        .await;
    let updated = precondition_failed(&app, &cal.account_id, r)?;
    let ev = store_result(&app, &state, &cal, updated).await?;
    sync::emit_data_changed(&app, Some(&cal.account_id), false, true, false);
    Ok(ev)
}

// ---------------------------------------------------------------------------------------------
// Sync + settings
// ---------------------------------------------------------------------------------------------

/// account_id None = all accounts. Returns after the sync completes.
#[tauri::command]
pub async fn sync_now(
    app: tauri::AppHandle,
    state: State<'_, AppState>,
    account_id: Option<String>,
) -> AppResult<()> {
    if state.oauth.is_none() {
        return Err(AppError::MissingCredentials);
    }
    match account_id {
        Some(id) => sync::sync_account(&app, &id).await,
        None => sync::sync_all(&app).await,
    }
}

#[tauri::command]
pub async fn get_settings(state: State<'_, AppState>) -> AppResult<Settings> {
    state.db.get_settings()
}

#[tauri::command]
pub async fn update_settings(
    app: tauri::AppHandle,
    state: State<'_, AppState>,
    settings: Settings,
) -> AppResult<Settings> {
    let mut s = settings;
    if s.week_starts_on > 6 {
        return Err(AppError::Invalid("weekStartsOn must be 0–6".into()));
    }
    s.sync_interval_minutes = s.sync_interval_minutes.clamp(1, 24 * 60);
    s.light_palette = crate::models::sanitize_palette_id(&s.light_palette);
    s.dark_palette = crate::models::sanitize_palette_id(&s.dark_palette);
    if let Some(id) = s.default_calendar_id.as_deref() {
        if state.db.get_calendar(id)?.is_none() {
            s.default_calendar_id = None;
        }
    }
    let previous = state.db.get_settings()?;
    state.db.put_settings(&s)?;
    if previous.sync_interval_minutes != s.sync_interval_minutes {
        sync::trigger_sync(&app);
    }
    Ok(s)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn acct(color: &str) -> Account {
        Account {
            id: color.into(),
            email: "x@example.com".into(),
            name: None,
            picture_url: None,
            color: color.into(),
            status: AccountStatus::Active,
            last_synced_at: None,
            connected_at: Utc::now(),
            hosted_domain: None,
            last_error: None,
            granted_scopes: vec![],
        }
    }

    #[test]
    fn account_colors_follow_connection_order_and_reuse_gaps() {
        assert_eq!(pick_account_color(&[]), "#3B6FE0");
        assert_eq!(pick_account_color(&[acct("#3B6FE0")]), "#E39B0E");
        assert_eq!(
            pick_account_color(&[acct("#E39B0E")]),
            "#3B6FE0",
            "a removed account frees its color"
        );
        let all: Vec<Account> = ACCOUNT_COLORS.iter().map(|c| acct(c)).collect();
        assert_eq!(pick_account_color(&all), "#3B6FE0");
    }
}
