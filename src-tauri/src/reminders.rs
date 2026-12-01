//! Reminder notifications. OWNER: data/sync agent.
//!
//! Every CHECK_INTERVAL the loop looks for reminders that fell due since the previous check: for events of
//! calendars that are visible with notifications on (Calendar.notify), not cancelled and not declined, each
//! entry of `reminder_minutes` (already resolved from the event's overrides / the calendar's defaults) is due
//! at start − minutes. All-day events count from local midnight of their start date (like Google).
//!
//! Shown reminders are recorded in the `fired_reminders` table (event id + start + minutes), so a restart
//! never shows one twice. The first check after launch only looks STARTUP_LOOKBACK_SECS back (reminders
//! missed while the app was closed are dropped); later checks catch up at most MAX_LOOKBACK_SECS (e.g. after
//! the Mac slept). Event titles are never logged.
use crate::db;
use crate::models::*;
use crate::state::AppState;
use chrono::{DateTime, Local, NaiveDate, NaiveTime, Timelike, Utc};
use std::collections::HashSet;
use std::time::Duration;
use tauri::{AppHandle, Manager};
use tauri_plugin_notification::NotificationExt;

const CHECK_INTERVAL: Duration = Duration::from_secs(30);
/// First check after launch: reminders due longer ago than this are not shown.
pub const STARTUP_LOOKBACK_SECS: i64 = 2 * 60;
/// Later checks catch up at most this far back (a check delayed by sleep shouldn't replay old reminders).
pub const MAX_LOOKBACK_SECS: i64 = 10 * 60;
/// Google allows reminders up to 4 weeks before an event.
const MAX_REMINDER_MINUTES: i64 = 40_320;
/// Margin on the candidate query (all-day rows were placed with the time zone of when they were cached).
const QUERY_MARGIN_SECS: i64 = 86_400;
/// Fired-reminder rows only need to outlive the lookback; keep them a while longer.
const FIRED_RETENTION_SECS: i64 = 2 * 86_400;
/// An event counts as over (no reminder shown) once it ended, but never earlier than this after its start.
const MIN_EVENT_SPAN_SECS: i64 = 5 * 60;

// ---------------------------------------------------------------------------------------------
// Pure helpers (unit-tested)
// ---------------------------------------------------------------------------------------------

/// The (from, to] range of reminder instants (unix seconds) a check at `now` covers, given the previous
/// check (None on the first check after launch).
pub fn check_window(last_check: Option<i64>, now: i64) -> (i64, i64) {
    let from = match last_check {
        None => now - STARTUP_LOOKBACK_SECS,
        Some(t) => t.max(now - MAX_LOOKBACK_SECS),
    };
    // A clock that moved backwards yields an empty window rather than an inverted one.
    (from.min(now), now)
}

/// Reminders of an event starting at `start_ts` that fall due in (from, to]: (minutes, due instant),
/// smallest minutes (= latest instant) first, duplicates removed.
pub fn due_reminders(start_ts: i64, minutes: &[u32], from: i64, to: i64) -> Vec<(u32, i64)> {
    let mut ms: Vec<u32> = minutes.to_vec();
    ms.sort_unstable();
    ms.dedup();
    ms.into_iter()
        .map(|m| (m, start_ts - i64::from(m) * 60))
        .filter(|&(_, at)| from < at && at <= to)
        .collect()
}

/// "Now", "In 10 min", "In 1 h 30 min", "In 2 days", "Started 3 min ago" for a timed event.
pub fn timed_lead(secs_until_start: i64) -> String {
    if secs_until_start < -60 {
        let m = (-secs_until_start + 30) / 60;
        return format!("Started {m} min ago");
    }
    let m = (secs_until_start + 30) / 60;
    match m {
        i64::MIN..=0 => "Now".into(),
        1..=59 => format!("In {m} min"),
        60..=1439 => match (m / 60, m % 60) {
            (h, 0) => format!("In {h} h"),
            (h, r) => format!("In {h} h {r} min"),
        },
        _ => match (m + 720) / 1440 {
            1 => "In 1 day".into(),
            d => format!("In {d} days"),
        },
    }
}

/// "Today", "Tomorrow", "In 3 days" for an all-day event starting on `start`.
pub fn day_lead(today: NaiveDate, start: NaiveDate) -> String {
    match (start - today).num_days() {
        i64::MIN..=0 => "Today".into(),
        1 => "Tomorrow".into(),
        d => format!("In {d} days"),
    }
}

fn clock(t: NaiveTime) -> (String, &'static str) {
    let (pm, h) = t.hour12();
    (
        format!("{h}:{:02}", t.minute()),
        if pm { "PM" } else { "AM" },
    )
}

/// "2:00 – 3:00 PM", or "11:30 AM – 1:00 PM" when the halves of the day differ.
pub fn time_range(start: NaiveTime, end: NaiveTime) -> String {
    let ((s, sm), (e, em)) = (clock(start), clock(end));
    if sm == em {
        format!("{s} – {e} {em}")
    } else {
        format!("{s} {sm} – {e} {em}")
    }
}

/// Notification body: the parts that are known, joined with " · ".
pub fn body_text(lead: &str, when: &str, location: Option<&str>, calendar: &str) -> String {
    let location = location.and_then(|l| l.lines().map(str::trim).find(|l| !l.is_empty()));
    [Some(lead), Some(when), location, Some(calendar.trim())]
        .into_iter()
        .flatten()
        .filter(|p| !p.is_empty())
        .collect::<Vec<_>>()
        .join(" · ")
}

// ---------------------------------------------------------------------------------------------
// Runtime
// ---------------------------------------------------------------------------------------------

/// A reminder to show now.
struct Due {
    title: String,
    body: String,
}

fn local_time(value: &str) -> Option<DateTime<Local>> {
    DateTime::parse_from_rfc3339(value)
        .ok()
        .map(|t| t.with_timezone(&Local))
}

fn describe(ev: &CalendarEvent, calendar: &str, start_ts: i64, now: i64) -> String {
    let today = Local::now().date_naive();
    let (lead, when) = if ev.all_day {
        let start = NaiveDate::parse_from_str(&ev.start, "%Y-%m-%d").unwrap_or(today);
        (day_lead(today, start), "All day".to_string())
    } else {
        let lead = timed_lead(start_ts - now);
        let when = match (local_time(&ev.start), local_time(&ev.end)) {
            (Some(s), Some(e)) => {
                let range = time_range(s.time(), e.time());
                if s.date_naive() == today {
                    range
                } else {
                    format!("{} {range}", s.format("%a"))
                }
            }
            _ => String::new(),
        };
        (lead, when)
    };
    body_text(&lead, &when, ev.location.as_deref(), calendar)
}

/// Finds the reminders due in (from, to], records them as fired and returns what to show. One
/// notification per event (several of its reminders due at once collapse into the latest), and one per
/// Google event when the same meeting sits in several connected calendars.
fn collect_due(state: &AppState, from: i64, to: i64) -> crate::error::AppResult<Vec<Due>> {
    let candidates = state.db.reminder_candidates(
        from - QUERY_MARGIN_SECS,
        to + MAX_REMINDER_MINUTES * 60 + QUERY_MARGIN_SECS,
    )?;
    let mut shown: HashSet<(String, i64)> = HashSet::new();
    let mut out = Vec::new();
    for (ev, calendar) in candidates {
        if ev.status == EventStatus::Cancelled
            || ev.self_response == Some(ResponseStatus::Declined)
            || ev.reminder_minutes.is_empty()
        {
            continue;
        }
        let Ok((start_ts, end_ts)) = db::event_range_ts(&ev) else {
            continue;
        };
        if end_ts.max(start_ts + MIN_EVENT_SPAN_SECS) <= to {
            continue; // already over
        }
        let due = due_reminders(start_ts, &ev.reminder_minutes, from, to);
        if due.is_empty() {
            continue;
        }
        let mut fresh = false;
        for &(minutes, at) in &due {
            fresh |= state
                .db
                .mark_reminder_fired(&ev.id, start_ts, minutes, at)?;
        }
        if !fresh || !shown.insert((ev.google_id.clone(), start_ts)) {
            continue;
        }
        let title = match ev.title.trim() {
            "" => "(No title)".to_string(),
            t => t.to_string(),
        };
        log::debug!("reminder due for event {}", ev.id);
        out.push(Due {
            title,
            body: describe(&ev, &calendar, start_ts, to),
        });
    }
    Ok(out)
}

fn check(app: &AppHandle, state: &AppState, from: i64, to: i64) {
    match collect_due(state, from, to) {
        Ok(due) => {
            for d in due {
                if let Err(e) = app
                    .notification()
                    .builder()
                    .title(d.title)
                    .body(d.body)
                    .show()
                {
                    log::warn!("couldn't show a reminder notification: {e}");
                }
            }
        }
        Err(e) => log::warn!("reminder check failed: {e}"),
    }
    if let Err(e) = state.db.prune_fired_reminders(to - FIRED_RETENTION_SECS) {
        log::debug!("couldn't prune fired reminders: {e}");
    }
}

fn ensure_permission(app: &AppHandle) {
    let notifications = app.notification();
    match notifications.permission_state() {
        Ok(tauri::plugin::PermissionState::Granted) => {
            log::info!("notifications: permission granted")
        }
        Ok(other) => match notifications.request_permission() {
            Ok(result) => log::info!("notifications: permission was {other:?}, asked: {result:?}"),
            Err(e) => log::warn!("notifications: couldn't ask for permission: {e}"),
        },
        Err(e) => log::warn!("notifications: couldn't read the permission state: {e}"),
    }
}

/// Spawns the reminder loop (call once from setup, after AppState is managed).
pub fn start(app: AppHandle) {
    tauri::async_runtime::spawn(async move {
        let Some(state) = app.try_state::<AppState>() else {
            log::error!("reminders not started: app state missing");
            return;
        };
        ensure_permission(&app);
        let mut ticker = tokio::time::interval(CHECK_INTERVAL);
        ticker.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
        let mut last_check: Option<i64> = None;
        loop {
            ticker.tick().await;
            let now = Utc::now().timestamp();
            let (from, to) = check_window(last_check, now);
            if from < to {
                check(&app, &state, from, to);
            }
            last_check = Some(now);
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    fn t(h: u32, m: u32) -> NaiveTime {
        NaiveTime::from_hms_opt(h, m, 0).unwrap()
    }

    #[test]
    fn first_check_only_looks_two_minutes_back() {
        assert_eq!(check_window(None, 10_000), (10_000 - 120, 10_000));
    }

    #[test]
    fn later_checks_continue_from_the_last_one_with_a_cap() {
        assert_eq!(check_window(Some(9_970), 10_000), (9_970, 10_000));
        // After a long sleep only the last MAX_LOOKBACK_SECS are replayed.
        assert_eq!(
            check_window(Some(1_000), 10_000),
            (10_000 - MAX_LOOKBACK_SECS, 10_000)
        );
        // A clock that went backwards gives an empty window.
        assert_eq!(check_window(Some(10_500), 10_000), (10_000, 10_000));
    }

    #[test]
    fn reminders_due_in_window_are_half_open() {
        let start = 100_000;
        // 10 min before → 99_400; 30 min before → 98_200.
        assert_eq!(
            due_reminders(start, &[30, 10, 10], 99_370, 99_400),
            vec![(10, 99_400)]
        );
        // `from` itself is excluded (it was covered by the previous check).
        assert!(due_reminders(start, &[10], 99_400, 99_430).is_empty());
        // Several due at once: latest (smallest minutes) first.
        assert_eq!(
            due_reminders(start, &[30, 10], 98_000, 100_000),
            vec![(10, 99_400), (30, 98_200)]
        );
        // A 0-minute reminder fires at the start.
        assert_eq!(
            due_reminders(start, &[0], 99_990, 100_000),
            vec![(0, 100_000)]
        );
        assert!(due_reminders(start, &[], 0, 200_000).is_empty());
    }

    #[test]
    fn consecutive_windows_fire_each_reminder_exactly_once() {
        let start = 50_000;
        let minutes = [0, 5, 10, 60];
        let mut last = Some(start - 4_000);
        let mut fired = Vec::new();
        let mut now = start - 3_990;
        while now <= start + 120 {
            let (from, to) = check_window(last, now);
            fired.extend(
                due_reminders(start, &minutes, from, to)
                    .into_iter()
                    .map(|d| d.0),
            );
            last = Some(now);
            now += 30;
        }
        fired.sort_unstable();
        assert_eq!(fired, vec![0, 5, 10, 60]);
    }

    #[test]
    fn lead_texts() {
        assert_eq!(timed_lead(600), "In 10 min");
        assert_eq!(timed_lead(590), "In 10 min");
        assert_eq!(timed_lead(10), "Now");
        assert_eq!(timed_lead(-30), "Now");
        assert_eq!(timed_lead(-180), "Started 3 min ago");
        assert_eq!(timed_lead(3_600), "In 1 h");
        assert_eq!(timed_lead(5_400), "In 1 h 30 min");
        assert_eq!(timed_lead(86_400), "In 1 day");
        assert_eq!(timed_lead(2 * 86_400), "In 2 days");
        let d = |day| NaiveDate::from_ymd_opt(2026, 12, day).unwrap();
        assert_eq!(day_lead(d(1), d(1)), "Today");
        assert_eq!(day_lead(d(1), d(2)), "Tomorrow");
        assert_eq!(day_lead(d(1), d(8)), "In 7 days");
    }

    #[test]
    fn time_ranges_and_body() {
        assert_eq!(time_range(t(14, 0), t(15, 0)), "2:00 – 3:00 PM");
        assert_eq!(time_range(t(11, 30), t(13, 0)), "11:30 AM – 1:00 PM");
        assert_eq!(time_range(t(0, 5), t(0, 45)), "12:05 – 12:45 AM");
        assert_eq!(
            body_text(
                "In 10 min",
                "2:00 – 3:00 PM",
                Some("Room 2\nBuilding A"),
                "Northwind"
            ),
            "In 10 min · 2:00 – 3:00 PM · Room 2 · Northwind"
        );
        assert_eq!(
            body_text("Tomorrow", "All day", Some("  "), "Personal"),
            "Tomorrow · All day · Personal"
        );
    }
}
