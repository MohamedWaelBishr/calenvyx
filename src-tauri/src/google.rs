//! Google Calendar API v3 REST client (reqwest). OWNER: data/sync agent.
//! Base: https://www.googleapis.com/calendar/v3
//!
//! Every request carries a bearer token from `TokenManager::access_token(account_id)`:
//!   401            → `tokens.invalidate` + one retry, then `AppError::ReauthRequired(account_id)`
//!   429 / 403 rate-limit reasons / 5xx → exponential backoff, 3 attempts in total
//!   404 / 410      → `AppError::NotFound`
//!   anything else  → `AppError::Google { status, message }` (message from `error.message`)
//!
//! Also holds the pure mappings Google JSON ⇄ models (unit-tested below).
use crate::db::{self, CalendarUpsert};
use crate::error::{AppError, AppResult};
use crate::models::*;
use crate::tokens::TokenManager;
use chrono::{DateTime, Local, NaiveDate, SecondsFormat, Utc};
use reqwest::{Method, StatusCode};
use serde::Deserialize;
use serde_json::{json, Map, Value};
use std::collections::HashSet;
use std::sync::Arc;
use std::time::Duration;
use url::Url;

pub const API_BASE: &str = "https://www.googleapis.com/calendar/v3";
const MAX_ATTEMPTS: u32 = 3;
const PAGE_SIZE_EVENTS: &str = "2500";
const PAGE_SIZE_CALENDARS: &str = "250";
const FALLBACK_CALENDAR_COLOR: &str = "#039BE5";

/// Google's fixed event color palette (colorId → background).
const EVENT_PALETTE: [&str; 11] = [
    "#7986CB", "#33B679", "#8E24AA", "#E67C73", "#F6BF26", "#F4511E", "#039BE5", "#616161",
    "#3F51B5", "#0B8043", "#D50000",
];

// ---------------------------------------------------------------------------------------------
// Google wire types (only the fields we use; everything optional/defaulted)
// ---------------------------------------------------------------------------------------------

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct GReminder {
    pub method: Option<String>,
    pub minutes: Option<i64>,
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct GCalendarListEntry {
    pub id: String,
    pub summary: Option<String>,
    pub summary_override: Option<String>,
    pub description: Option<String>,
    pub background_color: Option<String>,
    pub color_id: Option<String>,
    pub access_role: Option<String>,
    pub primary: bool,
    pub time_zone: Option<String>,
    pub default_reminders: Vec<GReminder>,
    pub deleted: bool,
    pub hidden: bool,
    pub selected: bool,
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
struct GCalendarList {
    items: Vec<GCalendarListEntry>,
    next_page_token: Option<String>,
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct GEventTime {
    pub date: Option<String>,
    pub date_time: Option<String>,
    pub time_zone: Option<String>,
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct GAttendee {
    pub email: Option<String>,
    pub display_name: Option<String>,
    pub response_status: Option<String>,
    pub organizer: bool,
    #[serde(rename = "self")]
    pub is_self: bool,
    pub optional: bool,
    pub resource: bool,
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct GPerson {
    pub email: Option<String>,
    pub display_name: Option<String>,
    #[serde(rename = "self")]
    pub is_self: bool,
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct GEntryPoint {
    pub entry_point_type: Option<String>,
    pub uri: Option<String>,
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct GConferenceData {
    pub entry_points: Vec<GEntryPoint>,
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct GReminders {
    pub use_default: bool,
    pub overrides: Option<Vec<GReminder>>,
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct GEvent {
    pub id: String,
    pub status: Option<String>,
    pub html_link: Option<String>,
    pub summary: Option<String>,
    pub description: Option<String>,
    pub location: Option<String>,
    pub color_id: Option<String>,
    pub start: Option<GEventTime>,
    pub end: Option<GEventTime>,
    pub recurrence: Option<Vec<String>>,
    pub recurring_event_id: Option<String>,
    pub attendees: Vec<GAttendee>,
    pub organizer: Option<GPerson>,
    pub hangout_link: Option<String>,
    pub conference_data: Option<GConferenceData>,
    pub reminders: Option<GReminders>,
    pub updated: Option<String>,
}

impl GEvent {
    pub fn is_cancelled(&self) -> bool {
        self.status.as_deref() == Some("cancelled")
    }
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
struct GEventList {
    items: Vec<GEvent>,
    next_page_token: Option<String>,
}

#[derive(Debug, Default, Deserialize)]
#[serde(default)]
struct GErrorEnvelope {
    error: GErrorBody,
}

#[derive(Debug, Default, Deserialize)]
#[serde(default)]
struct GErrorBody {
    message: Option<String>,
    errors: Vec<GErrorItem>,
}

#[derive(Debug, Default, Deserialize)]
#[serde(default)]
struct GErrorItem {
    reason: Option<String>,
}

// ---------------------------------------------------------------------------------------------
// Error classification
// ---------------------------------------------------------------------------------------------

#[derive(Debug, PartialEq)]
enum Failure {
    Unauthorized,
    Retryable(u16, String),
    NotFound(String),
    Other(u16, String),
}

const RATE_LIMIT_REASONS: &[&str] = &[
    "rateLimitExceeded",
    "userRateLimitExceeded",
    "quotaExceeded",
];

fn classify(status: u16, body: &str) -> Failure {
    let env: GErrorEnvelope = serde_json::from_str(body).unwrap_or_default();
    let message = env
        .error
        .message
        .filter(|m| !m.trim().is_empty())
        .unwrap_or_else(|| {
            StatusCode::from_u16(status)
                .ok()
                .and_then(|s| s.canonical_reason())
                .unwrap_or("Request failed")
                .to_string()
        });
    let rate_limited = env.error.errors.iter().any(|e| {
        e.reason
            .as_deref()
            .is_some_and(|r| RATE_LIMIT_REASONS.contains(&r))
    });
    match status {
        401 => Failure::Unauthorized,
        429 => Failure::Retryable(status, message),
        403 if rate_limited => Failure::Retryable(status, message),
        404 | 410 => Failure::NotFound(message),
        500 | 502 | 503 | 504 => Failure::Retryable(status, message),
        _ => Failure::Other(status, message),
    }
}

#[cfg(not(test))]
const BACKOFF_BASE_MS: u64 = 1000;
#[cfg(test)]
const BACKOFF_BASE_MS: u64 = 5;

fn backoff(attempt: u32) -> Duration {
    use rand::Rng;
    let base = BACKOFF_BASE_MS << attempt.min(4); // 1 s, 2 s, 4 s …
    Duration::from_millis(base + rand::thread_rng().gen_range(0..=BACKOFF_BASE_MS / 4))
}

// ---------------------------------------------------------------------------------------------
// Client
// ---------------------------------------------------------------------------------------------

/// Query for events.list.
#[derive(Debug, Clone, Default)]
pub struct EventsQuery {
    pub time_min: Option<DateTime<Utc>>,
    pub time_max: Option<DateTime<Utc>>,
    pub updated_min: Option<DateTime<Utc>>,
    pub show_deleted: bool,
    /// singleEvents=true expands recurring series into instances; false returns masters + exceptions.
    pub single_events: bool,
}

/// Per-request options of `GoogleClient::send`.
#[derive(Debug, Clone, Copy, Default)]
struct SendOpts<'a> {
    /// Sent as If-Match: Google answers 412 when the resource changed since that etag.
    if_match: Option<&'a str>,
    /// A POST that is safe to repeat after a timeout / 5xx (client-chosen id, or verified by the caller).
    repeatable: bool,
}

fn rfc3339(t: &DateTime<Utc>) -> String {
    t.to_rfc3339_opts(SecondsFormat::Secs, true)
}

/// Cheap to clone (reqwest::Client and the token manager are reference-counted).
#[derive(Clone)]
pub struct GoogleClient {
    http: reqwest::Client,
    tokens: Arc<TokenManager>,
    base: Url,
}

impl GoogleClient {
    pub fn new(http: reqwest::Client, tokens: Arc<TokenManager>) -> Self {
        // API_BASE is a constant valid URL.
        let base = Url::parse(API_BASE).unwrap_or_else(|_| unreachable!("API_BASE is valid"));
        GoogleClient { http, tokens, base }
    }

    /// Client against another base URL (tests use a local fake server).
    #[cfg(test)]
    fn with_base(http: reqwest::Client, tokens: Arc<TokenManager>, base: &str) -> Self {
        GoogleClient {
            http,
            tokens,
            base: Url::parse(base).unwrap_or_else(|e| panic!("bad base {base}: {e}")),
        }
    }

    fn url(&self, segments: &[&str], query: &[(&str, &str)]) -> AppResult<Url> {
        build_url(&self.base, segments, query)
    }

    /// Sends one API request with auth, retry and error mapping. Returns None for empty (204) bodies.
    ///
    /// Failures where the request never reached Google (connect errors, 429 / rate-limit 403) are always
    /// retried. Ambiguous failures (timeouts, 5xx: the write may have been applied) are retried only when
    /// repeating the request is safe — every method but POST, or a POST marked `repeatable`.
    async fn send(
        &self,
        account_id: &str,
        method: Method,
        url: Url,
        body: Option<&Value>,
        opts: SendOpts<'_>,
    ) -> AppResult<Option<Value>> {
        let retry_ambiguous = opts.repeatable || method != Method::POST;
        let mut reauthed = false;
        let mut attempt = 0u32;
        loop {
            let token = self.tokens.access_token(account_id).await?;
            let mut req = self
                .http
                .request(method.clone(), url.clone())
                .bearer_auth(&token);
            if let Some(etag) = opts.if_match {
                req = req.header(reqwest::header::IF_MATCH, etag);
            }
            if let Some(b) = body {
                req = req.json(b);
            }
            let resp = match req.send().await {
                Ok(r) => r,
                Err(e)
                    if (e.is_connect() || (retry_ambiguous && e.is_timeout()))
                        && attempt + 1 < MAX_ATTEMPTS =>
                {
                    log::debug!("{method} {} network error, retrying: {e}", url.path());
                    tokio::time::sleep(backoff(attempt)).await;
                    attempt += 1;
                    continue;
                }
                Err(e) => return Err(AppError::Network(e.without_url().to_string())),
            };
            let status = resp.status();
            if status.is_success() {
                let bytes = resp
                    .bytes()
                    .await
                    .map_err(|e| AppError::Network(e.without_url().to_string()))?;
                if bytes.iter().all(|b| b.is_ascii_whitespace()) {
                    return Ok(None);
                }
                return Ok(Some(serde_json::from_slice(&bytes)?));
            }
            let text = resp.text().await.unwrap_or_default();
            match classify(status.as_u16(), &text) {
                Failure::Unauthorized if !reauthed => {
                    log::info!("401 from Google for account {account_id}; refreshing access token");
                    self.tokens.invalidate(account_id).await;
                    reauthed = true;
                }
                Failure::Unauthorized => {
                    return Err(AppError::ReauthRequired(account_id.to_string()))
                }
                Failure::Retryable(code, msg) => {
                    attempt += 1;
                    let ambiguous = status.is_server_error();
                    if attempt >= MAX_ATTEMPTS || (ambiguous && !retry_ambiguous) {
                        return Err(AppError::Google {
                            status: code,
                            message: msg,
                        });
                    }
                    let wait = backoff(attempt - 1);
                    log::warn!(
                        "{method} {} → {code} ({msg}); retrying in {} ms",
                        url.path(),
                        wait.as_millis()
                    );
                    tokio::time::sleep(wait).await;
                }
                Failure::NotFound(msg) => return Err(AppError::NotFound(msg)),
                Failure::Other(code, msg) => {
                    return Err(AppError::Google {
                        status: code,
                        message: msg,
                    })
                }
            }
        }
    }

    async fn send_json<T: serde::de::DeserializeOwned>(
        &self,
        account_id: &str,
        method: Method,
        url: Url,
        body: Option<&Value>,
        opts: SendOpts<'_>,
    ) -> AppResult<T> {
        let v = self
            .send(account_id, method, url, body, opts)
            .await?
            .ok_or_else(|| AppError::Other("empty response from Google".into()))?;
        Ok(serde_json::from_value(v)?)
    }

    /// All entries of the user's calendar list (paginated).
    pub async fn calendar_list(&self, account_id: &str) -> AppResult<Vec<GCalendarListEntry>> {
        let mut out = Vec::new();
        let mut page: Option<String> = None;
        loop {
            let mut q = vec![("maxResults", PAGE_SIZE_CALENDARS)];
            if let Some(p) = page.as_deref() {
                q.push(("pageToken", p));
            }
            let url = self.url(&["users", "me", "calendarList"], &q)?;
            let list: GCalendarList = self
                .send_json(account_id, Method::GET, url, None, SendOpts::default())
                .await?;
            out.extend(list.items.into_iter().filter(|c| !c.deleted));
            match list.next_page_token {
                Some(t) if !t.is_empty() => page = Some(t),
                _ => break,
            }
        }
        Ok(out)
    }

    /// events.list (all pages). `query.single_events` picks expanded instances vs. masters + exceptions.
    pub async fn events_list(
        &self,
        account_id: &str,
        calendar_id: &str,
        query: &EventsQuery,
    ) -> AppResult<Vec<GEvent>> {
        let time_min = query.time_min.as_ref().map(rfc3339);
        let time_max = query.time_max.as_ref().map(rfc3339);
        let updated_min = query.updated_min.as_ref().map(rfc3339);
        let mut out = Vec::new();
        let mut page: Option<String> = None;
        loop {
            let mut q: Vec<(&str, &str)> = vec![
                (
                    "singleEvents",
                    if query.single_events { "true" } else { "false" },
                ),
                ("maxResults", PAGE_SIZE_EVENTS),
                (
                    "showDeleted",
                    if query.show_deleted { "true" } else { "false" },
                ),
            ];
            if let Some(v) = time_min.as_deref() {
                q.push(("timeMin", v));
            }
            if let Some(v) = time_max.as_deref() {
                q.push(("timeMax", v));
            }
            if let Some(v) = updated_min.as_deref() {
                q.push(("updatedMin", v));
            }
            if let Some(p) = page.as_deref() {
                q.push(("pageToken", p));
            }
            let url = self.url(&["calendars", calendar_id, "events"], &q)?;
            let list: GEventList = self
                .send_json(account_id, Method::GET, url, None, SendOpts::default())
                .await?;
            out.extend(list.items);
            match list.next_page_token {
                Some(t) if !t.is_empty() => page = Some(t),
                _ => break,
            }
        }
        Ok(out)
    }

    /// Instances of a recurring series in [time_min, time_max) (all pages).
    pub async fn events_instances(
        &self,
        account_id: &str,
        calendar_id: &str,
        event_id: &str,
        time_min: DateTime<Utc>,
        time_max: DateTime<Utc>,
    ) -> AppResult<Vec<GEvent>> {
        let (tmin, tmax) = (rfc3339(&time_min), rfc3339(&time_max));
        let mut out = Vec::new();
        let mut page: Option<String> = None;
        loop {
            let mut q: Vec<(&str, &str)> = vec![
                ("timeMin", &tmin),
                ("timeMax", &tmax),
                ("maxResults", PAGE_SIZE_EVENTS),
                ("showDeleted", "false"),
            ];
            if let Some(p) = page.as_deref() {
                q.push(("pageToken", p));
            }
            let url = self.url(
                &["calendars", calendar_id, "events", event_id, "instances"],
                &q,
            )?;
            let list: GEventList = self
                .send_json(account_id, Method::GET, url, None, SendOpts::default())
                .await?;
            out.extend(list.items);
            match list.next_page_token {
                Some(t) if !t.is_empty() => page = Some(t),
                _ => break,
            }
        }
        Ok(out)
    }

    pub async fn events_get(
        &self,
        account_id: &str,
        calendar_id: &str,
        event_id: &str,
    ) -> AppResult<GEvent> {
        Ok(serde_json::from_value(
            self.events_get_raw(account_id, calendar_id, event_id)
                .await?,
        )?)
    }

    /// Raw JSON of an event (used when a patch must echo back fields we don't model, e.g. attendees).
    pub async fn events_get_raw(
        &self,
        account_id: &str,
        calendar_id: &str,
        event_id: &str,
    ) -> AppResult<Value> {
        let url = self.url(&["calendars", calendar_id, "events", event_id], &[])?;
        self.send_json(account_id, Method::GET, url, None, SendOpts::default())
            .await
    }

    /// events.insert. `add_meet` requests a Google Meet link (conferenceDataVersion=1 + createRequest).
    /// `send_updates` → sendUpdates=all (pass true when the event has guests).
    pub async fn events_insert(
        &self,
        account_id: &str,
        calendar_id: &str,
        body: &Value,
        add_meet: bool,
        send_updates: bool,
    ) -> AppResult<GEvent> {
        let mut body = body.clone();
        if add_meet {
            add_meet_request(&mut body);
        }
        let mut q: Vec<(&str, &str)> = Vec::new();
        if add_meet {
            q.push(("conferenceDataVersion", "1"));
        }
        if send_updates {
            q.push(("sendUpdates", "all"));
        }
        // A client-chosen id makes the POST idempotent: a retry after a timeout / 5xx that Google had in
        // fact applied answers 409 instead of creating a second copy (and a second round of invitations).
        let id = ensure_event_id(&mut body);
        let url = self.url(&["calendars", calendar_id, "events"], &q)?;
        let opts = SendOpts {
            repeatable: true,
            ..SendOpts::default()
        };
        match self
            .send_json(account_id, Method::POST, url, Some(&body), opts)
            .await
        {
            Err(AppError::Google {
                status: 409,
                message,
            }) => match self.events_get(account_id, calendar_id, &id).await {
                Ok(existing) => {
                    log::info!("insert of event {id} was already applied by an earlier attempt");
                    Ok(existing)
                }
                Err(_) => Err(AppError::Google {
                    status: 409,
                    message,
                }),
            },
            other => other,
        }
    }

    /// events.patch. `conference` must be true when the body touches conferenceData. `if_match` (an etag)
    /// makes Google reject the patch with 412 when the event changed since it was read.
    #[allow(clippy::too_many_arguments)]
    pub async fn events_patch(
        &self,
        account_id: &str,
        calendar_id: &str,
        event_id: &str,
        body: &Value,
        conference: bool,
        send_updates: bool,
        if_match: Option<&str>,
    ) -> AppResult<GEvent> {
        let mut q: Vec<(&str, &str)> = Vec::new();
        if conference {
            q.push(("conferenceDataVersion", "1"));
        }
        if send_updates {
            q.push(("sendUpdates", "all"));
        }
        let url = self.url(&["calendars", calendar_id, "events", event_id], &q)?;
        let opts = SendOpts {
            if_match,
            ..SendOpts::default()
        };
        self.send_json(account_id, Method::PATCH, url, Some(body), opts)
            .await
    }

    /// events.delete with sendUpdates=all.
    pub async fn events_delete(
        &self,
        account_id: &str,
        calendar_id: &str,
        event_id: &str,
    ) -> AppResult<()> {
        let url = self.url(
            &["calendars", calendar_id, "events", event_id],
            &[("sendUpdates", "all")],
        )?;
        self.send(account_id, Method::DELETE, url, None, SendOpts::default())
            .await
            .map(|_| ())
    }

    /// events.move to another calendar of the same account (changes the organizer calendar).
    pub async fn events_move(
        &self,
        account_id: &str,
        calendar_id: &str,
        event_id: &str,
        destination_calendar_id: &str,
    ) -> AppResult<GEvent> {
        let url = self.url(
            &["calendars", calendar_id, "events", event_id, "move"],
            &[("destination", destination_calendar_id)],
        )?;
        // Retrying is safe: if an earlier attempt was applied, the retry gets 404 from the source
        // calendar and the event is found in the destination below.
        let opts = SendOpts {
            repeatable: true,
            ..SendOpts::default()
        };
        match self
            .send_json(account_id, Method::POST, url, None, opts)
            .await
        {
            Err(AppError::NotFound(msg)) => match self
                .events_get(account_id, destination_calendar_id, event_id)
                .await
            {
                Ok(moved) if !moved.is_cancelled() => Ok(moved),
                _ => Err(AppError::NotFound(msg)),
            },
            other => other,
        }
    }
}

/// Builds base/<segments…>?<query>, percent-encoding each segment (calendar ids contain '@' and '#').
fn build_url(base: &Url, segments: &[&str], query: &[(&str, &str)]) -> AppResult<Url> {
    let mut url = base.clone();
    url.path_segments_mut()
        .map_err(|_| AppError::Other("invalid API base URL".into()))?
        .pop_if_empty()
        .extend(segments);
    if !query.is_empty() {
        let mut q = url.query_pairs_mut();
        for (k, v) in query {
            q.append_pair(k, v);
        }
    }
    Ok(url)
}

/// Makes sure an insert body carries a client-chosen event id (base32hex: a UUID v4 without hyphens is
/// 32 chars of 0-9a-f) and returns it.
pub fn ensure_event_id(body: &mut Value) -> String {
    if let Some(id) = body
        .get("id")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
    {
        return id.to_string();
    }
    let id = uuid::Uuid::new_v4().simple().to_string();
    if let Some(obj) = body.as_object_mut() {
        obj.insert("id".into(), json!(id));
    }
    id
}

/// Adds conferenceData.createRequest for a new Google Meet link.
pub fn add_meet_request(body: &mut Value) {
    if let Some(obj) = body.as_object_mut() {
        obj.insert(
            "conferenceData".into(),
            json!({
                "createRequest": {
                    "requestId": uuid::Uuid::new_v4().to_string(),
                    "conferenceSolutionKey": { "type": "hangoutsMeet" }
                }
            }),
        );
    }
}

// ---------------------------------------------------------------------------------------------
// Mapping: Google → models
// ---------------------------------------------------------------------------------------------

/// "#abc" / "#AABBCC" / "aabbcc" → "#AABBCC". None when not a hex color.
pub fn normalize_hex(s: &str) -> Option<String> {
    let h = s.trim().trim_start_matches('#');
    if !h.chars().all(|c| c.is_ascii_hexdigit()) {
        return None;
    }
    match h.len() {
        6 => Some(format!("#{}", h.to_ascii_uppercase())),
        3 => Some(format!(
            "#{}",
            h.chars()
                .flat_map(|c| [c, c])
                .collect::<String>()
                .to_ascii_uppercase()
        )),
        _ => None,
    }
}

/// Google event colorId ("1".."11") → hex.
pub fn event_color_hex(color_id: &str) -> Option<&'static str> {
    color_id
        .trim()
        .parse::<usize>()
        .ok()
        .and_then(|i| i.checked_sub(1))
        .and_then(|i| EVENT_PALETTE.get(i))
        .copied()
}

fn reminder_minutes(list: &[GReminder]) -> Vec<u32> {
    let mut v: Vec<u32> = list
        .iter()
        .filter_map(|r| r.minutes)
        .filter_map(|m| u32::try_from(m).ok())
        .collect();
    v.sort_unstable();
    v.dedup();
    v
}

/// calendarList entry → DB upsert record.
pub fn map_calendar(c: &GCalendarListEntry) -> CalendarUpsert {
    let name = c
        .summary_override
        .as_deref()
        .or(c.summary.as_deref())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or(&c.id)
        .to_string();
    CalendarUpsert {
        google_id: c.id.clone(),
        name,
        description: c.description.clone().filter(|d| !d.trim().is_empty()),
        google_color: c
            .background_color
            .as_deref()
            .and_then(normalize_hex)
            .unwrap_or_else(|| FALLBACK_CALENDAR_COLOR.to_string()),
        access_role: AccessRole::from_google(c.access_role.as_deref().unwrap_or("reader")),
        primary: c.primary,
        time_zone: c.time_zone.clone(),
        default_reminders: reminder_minutes(&c.default_reminders),
    }
}

fn response_status(s: Option<&str>) -> ResponseStatus {
    match s {
        Some("accepted") => ResponseStatus::Accepted,
        Some("declined") => ResponseStatus::Declined,
        Some("tentative") => ResponseStatus::Tentative,
        _ => ResponseStatus::NeedsAction,
    }
}

pub fn response_status_str(r: ResponseStatus) -> &'static str {
    match r {
        ResponseStatus::Accepted => "accepted",
        ResponseStatus::Declined => "declined",
        ResponseStatus::Tentative => "tentative",
        ResponseStatus::NeedsAction => "needsAction",
    }
}

/// Google dateTime → RFC3339 in the local offset (consistent strings for the frontend).
fn normalize_date_time(s: &str) -> String {
    match DateTime::parse_from_rfc3339(s) {
        Ok(t) => t
            .with_timezone(&Local)
            .to_rfc3339_opts(SecondsFormat::Secs, false),
        Err(_) => s.to_string(),
    }
}

/// Context needed to map a Google event into our model.
pub struct EventContext<'a> {
    pub calendar_id: &'a str,
    pub account_id: &'a str,
    /// The calendar's default reminders (used when the event says useDefault).
    pub default_reminders: &'a [u32],
}

/// Google event → CalendarEvent. `series_recurrence` fills `recurrence` for instances of a series
/// (a master's own `recurrence` wins). Fails only when start/end are missing (cancelled stubs).
pub fn map_event(
    g: &GEvent,
    ctx: &EventContext<'_>,
    series_recurrence: Option<&[String]>,
) -> AppResult<CalendarEvent> {
    let start = g
        .start
        .as_ref()
        .ok_or_else(|| AppError::Invalid(format!("event {} has no start", g.id)))?;
    let end = g.end.as_ref().unwrap_or(start);
    let (start_s, end_s, all_day) = match (&start.date, &start.date_time) {
        (Some(d), _) => {
            let end_d = end.date.clone().unwrap_or_else(|| {
                NaiveDate::parse_from_str(d, "%Y-%m-%d")
                    .ok()
                    .and_then(|x| x.succ_opt())
                    .map(|x| x.format("%Y-%m-%d").to_string())
                    .unwrap_or_else(|| d.clone())
            });
            (d.clone(), end_d, true)
        }
        (None, Some(dt)) => {
            let end_dt = end.date_time.as_deref().unwrap_or(dt);
            (normalize_date_time(dt), normalize_date_time(end_dt), false)
        }
        (None, None) => return Err(AppError::Invalid(format!("event {} has no start", g.id))),
    };

    let attendees: Vec<Attendee> = g
        .attendees
        .iter()
        .filter_map(|a| {
            Some(Attendee {
                email: a.email.clone()?,
                name: a.display_name.clone(),
                response_status: response_status(a.response_status.as_deref()),
                organizer: a.organizer,
                is_self: a.is_self,
                optional: a.optional,
            })
        })
        .collect();
    let self_response = attendees
        .iter()
        .find(|a| a.is_self)
        .map(|a| a.response_status);

    let meet_url = g
        .hangout_link
        .clone()
        .filter(|s| !s.is_empty())
        .or_else(|| {
            g.conference_data.as_ref().and_then(|cd| {
                cd.entry_points
                    .iter()
                    .find(|e| e.entry_point_type.as_deref() == Some("video"))
                    .and_then(|e| e.uri.clone())
            })
        });

    let reminder_minutes = match &g.reminders {
        Some(r) if !r.use_default => reminder_minutes(r.overrides.as_deref().unwrap_or(&[])),
        _ => ctx.default_reminders.to_vec(),
    };

    let status = match g.status.as_deref() {
        Some("cancelled") => EventStatus::Cancelled,
        Some("tentative") => EventStatus::Tentative,
        _ => EventStatus::Confirmed,
    };

    let recurrence = g
        .recurrence
        .clone()
        .or_else(|| series_recurrence.map(<[String]>::to_vec))
        .unwrap_or_default();

    Ok(CalendarEvent {
        id: db::event_id(ctx.calendar_id, &g.id),
        calendar_id: ctx.calendar_id.to_string(),
        account_id: ctx.account_id.to_string(),
        google_id: g.id.clone(),
        title: g
            .summary
            .clone()
            .filter(|s| !s.trim().is_empty())
            .unwrap_or_else(|| "(No title)".to_string()),
        description: g.description.clone().filter(|s| !s.is_empty()),
        location: g.location.clone().filter(|s| !s.trim().is_empty()),
        start: start_s,
        end: end_s,
        all_day,
        time_zone: start.time_zone.clone(),
        recurrence,
        recurring_event_id: g.recurring_event_id.clone(),
        meet_url,
        html_link: g.html_link.clone(),
        attendees,
        organizer_email: g.organizer.as_ref().and_then(|o| o.email.clone()),
        self_response,
        status,
        reminder_minutes,
        color: g
            .color_id
            .as_deref()
            .and_then(event_color_hex)
            .map(str::to_string),
        updated: g
            .updated
            .as_deref()
            .and_then(|u| DateTime::parse_from_rfc3339(u).ok())
            .map(|t| t.with_timezone(&Utc)),
    })
}

// ---------------------------------------------------------------------------------------------
// Mapping: EventDraft → Google request bodies
// ---------------------------------------------------------------------------------------------

/// Best-effort IANA name of the system time zone (TZ env, then /etc/localtime symlink on macOS).
pub fn local_iana_time_zone() -> Option<String> {
    if let Ok(tz) = std::env::var("TZ") {
        let tz = tz.trim_start_matches(':').to_string();
        if tz.contains('/') {
            return Some(tz);
        }
    }
    let target = std::fs::read_link("/etc/localtime").ok()?;
    let s = target.to_string_lossy();
    s.split("zoneinfo/").nth(1).map(str::to_string)
}

fn clean_opt(s: &Option<String>) -> Option<String> {
    s.as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
}

/// Trimmed, de-duplicated (case-insensitive) guest emails; errors on obviously invalid entries.
pub fn clean_attendees(list: &[String]) -> AppResult<Vec<String>> {
    let mut seen = HashSet::new();
    let mut out = Vec::new();
    for raw in list {
        let e = raw.trim();
        if e.is_empty() {
            continue;
        }
        let valid = e
            .split_once('@')
            .is_some_and(|(l, d)| !l.is_empty() && d.contains('.') && !e.contains(' '));
        if !valid {
            return Err(AppError::Invalid(format!(
                "\"{e}\" isn't a valid email address"
            )));
        }
        if seen.insert(e.to_ascii_lowercase()) {
            out.push(e.to_string());
        }
    }
    Ok(out)
}

/// Validates the draft's times; returns (start_ts, end_ts).
pub fn validate_draft_times(d: &EventDraft) -> AppResult<(i64, i64)> {
    let s = db::event_time_ts(&d.start, d.all_day)?;
    let e = db::event_time_ts(&d.end, d.all_day)?;
    if d.all_day && e <= s {
        return Err(AppError::Invalid(
            "an all-day event must end after it starts".into(),
        ));
    }
    if e < s {
        return Err(AppError::Invalid("the event ends before it starts".into()));
    }
    Ok((s, e))
}

/// start/end objects. In patches the other representation is nulled so Google switches kinds cleanly.
fn time_json(value: &str, all_day: bool, tz: Option<&str>, for_patch: bool) -> Value {
    let mut o = Map::new();
    if all_day {
        o.insert("date".into(), json!(value));
        if for_patch {
            o.insert("dateTime".into(), Value::Null);
            o.insert("timeZone".into(), Value::Null);
        }
    } else {
        o.insert("dateTime".into(), json!(value));
        if let Some(tz) = tz {
            o.insert("timeZone".into(), json!(tz));
        }
        if for_patch {
            o.insert("date".into(), Value::Null);
        }
    }
    Value::Object(o)
}

fn reminders_json(mins: &Option<Vec<u32>>) -> Value {
    match mins {
        Some(list) => {
            let mut l = list.clone();
            l.sort_unstable();
            l.dedup();
            json!({
                "useDefault": false,
                "overrides": l.iter().map(|m| json!({"method": "popup", "minutes": m})).collect::<Vec<_>>()
            })
        }
        None => json!({ "useDefault": true }),
    }
}

/// The time zone sent with timed events: draft → system → calendar.
fn draft_time_zone(d: &EventDraft, calendar_tz: Option<&str>) -> Option<String> {
    clean_opt(&d.time_zone)
        .or_else(local_iana_time_zone)
        .or_else(|| calendar_tz.map(str::to_string))
}

/// Full body for events.insert (Meet createRequest is added by `events_insert`).
pub fn draft_to_insert_body(d: &EventDraft, calendar_tz: Option<&str>) -> AppResult<Value> {
    validate_draft_times(d)?;
    let tz = draft_time_zone(d, calendar_tz);
    let mut o = Map::new();
    o.insert("summary".into(), json!(d.title.trim()));
    if let Some(desc) = clean_opt(&d.description) {
        o.insert("description".into(), json!(desc));
    }
    if let Some(loc) = clean_opt(&d.location) {
        o.insert("location".into(), json!(loc));
    }
    o.insert(
        "start".into(),
        time_json(&d.start, d.all_day, tz.as_deref(), false),
    );
    o.insert(
        "end".into(),
        time_json(&d.end, d.all_day, tz.as_deref(), false),
    );
    let rec: Vec<&String> = d
        .recurrence
        .iter()
        .filter(|r| !r.trim().is_empty())
        .collect();
    if !rec.is_empty() {
        o.insert("recurrence".into(), json!(rec));
    }
    let guests = clean_attendees(&d.attendees)?;
    if !guests.is_empty() {
        o.insert(
            "attendees".into(),
            json!(guests
                .iter()
                .map(|e| json!({"email": e}))
                .collect::<Vec<_>>()),
        );
    }
    o.insert("reminders".into(), reminders_json(&d.reminder_minutes));
    Ok(Value::Object(o))
}

/// Minimal events.patch body: only what the user changed. Recurrence is never sent for a single instance.
pub struct PatchBody {
    pub body: Value,
    /// conferenceData is part of the body (needs conferenceDataVersion=1).
    pub conference: bool,
    /// Guests to add / remove. Applied by the caller onto the LIVE attendee list (`apply_guest_change`),
    /// never rebuilt from the cache, so guests added elsewhere and fresh RSVPs survive.
    pub guests: Option<GuestChange>,
}

impl PatchBody {
    /// Nothing to send to Google.
    pub fn is_empty(&self) -> bool {
        self.guests.is_none() && self.body.as_object().is_some_and(|o| o.is_empty())
    }
}

#[derive(Debug, Clone, PartialEq, Default)]
pub struct GuestChange {
    /// Emails as typed (trimmed).
    pub added: Vec<String>,
    /// Lower-cased emails.
    pub removed: HashSet<String>,
}

fn clean_recurrence(r: &[String]) -> Vec<String> {
    r.iter()
        .map(|l| l.trim())
        .filter(|l| !l.is_empty())
        .map(str::to_string)
        .collect()
}

fn sorted_reminders(r: &Option<Vec<u32>>) -> Option<Vec<u32>> {
    r.clone().map(|mut v| {
        v.sort_unstable();
        v.dedup();
        v
    })
}

/// What a repeat rule means at the level of the composer's Repeat menu: the frequency, interval, how
/// many weekdays, and the end. The composer re-derives BYDAY / BYMONTHDAY from the date when an
/// occurrence is moved to another day; that alone must not count as "the user changed Repeat".
fn repeat_signature(rec: &[String]) -> Option<Vec<(String, String)>> {
    let line = rec
        .iter()
        .map(|l| l.trim())
        .find(|l| l.to_ascii_uppercase().starts_with("RRULE:"))?;
    let mut sig: Vec<(String, String)> = line[6..]
        .split(';')
        .filter_map(|part| part.split_once('='))
        .map(|(k, v)| (k.trim().to_ascii_uppercase(), v.trim().to_ascii_uppercase()))
        .filter_map(|(k, v)| match k.as_str() {
            "FREQ" | "COUNT" | "UNTIL" => Some((k, v)),
            "INTERVAL" if v != "1" => Some((k, v)),
            "BYDAY" => Some((k, v.split(',').count().to_string())),
            _ => None,
        })
        .collect();
    sig.sort();
    Some(sig)
}

/// Times of `d` differ from (start, end, all_day, tz) of the reference.
fn times_differ(d: &EventDraft, start: &str, end: &str, all_day: bool, tz: Option<&str>) -> bool {
    if d.all_day != all_day {
        return true;
    }
    let a = db::event_time_ts(&d.start, d.all_day).ok() != db::event_time_ts(start, all_day).ok();
    let b = db::event_time_ts(&d.end, d.all_day).ok() != db::event_time_ts(end, all_day).ok();
    let tz_changed =
        !d.all_day && clean_opt(&d.time_zone).is_some() && clean_opt(&d.time_zone).as_deref() != tz;
    a || b || tz_changed
}

/// Patch for `existing` from `d`. With `base` (the draft as the editor first built it) only fields the
/// user changed relative to `base` are sent, so a stale editor never reverts changes made elsewhere.
/// Without it, fields are compared with the cached `existing` event.
pub fn draft_to_patch_body(
    d: &EventDraft,
    existing: &CalendarEvent,
    base: Option<&EventDraft>,
    calendar_tz: Option<&str>,
) -> AppResult<PatchBody> {
    validate_draft_times(d)?;
    let mut o = Map::new();

    let title = d.title.trim();
    let title_changed = match base {
        Some(b) => title != b.title.trim(),
        None => title != existing.title,
    };
    if title_changed {
        o.insert("summary".into(), json!(title));
    }
    let desc = clean_opt(&d.description);
    if desc != clean_opt(base.map_or(&existing.description, |b| &b.description)) {
        o.insert("description".into(), json!(desc.unwrap_or_default()));
    }
    let loc = clean_opt(&d.location);
    if loc != clean_opt(base.map_or(&existing.location, |b| &b.location)) {
        o.insert("location".into(), json!(loc.unwrap_or_default()));
    }

    let times_changed = match base {
        Some(b) => times_differ(
            d,
            &b.start,
            &b.end,
            b.all_day,
            clean_opt(&b.time_zone).as_deref(),
        ),
        None => times_differ(
            d,
            &existing.start,
            &existing.end,
            existing.all_day,
            existing.time_zone.as_deref(),
        ),
    };
    let is_instance = existing.recurring_event_id.is_some();
    let rec = clean_recurrence(&d.recurrence);
    let ref_rec = clean_recurrence(base.map_or(&existing.recurrence, |b| &b.recurrence));
    if is_instance && repeat_signature(&rec) != repeat_signature(&ref_rec) {
        return Err(AppError::Invalid(
            "Changing how a recurring event repeats isn't supported for a single occurrence yet. \
             Edit the series in Google Calendar instead."
                .into(),
        ));
    }
    let rec_changed = !is_instance && rec != ref_rec;
    if times_changed || rec_changed {
        // Recurring events require a time zone on start/end, so always send it with the times.
        let tz = draft_time_zone(d, calendar_tz).or_else(|| existing.time_zone.clone());
        o.insert(
            "start".into(),
            time_json(&d.start, d.all_day, tz.as_deref(), true),
        );
        o.insert(
            "end".into(),
            time_json(&d.end, d.all_day, tz.as_deref(), true),
        );
    }
    if rec_changed {
        o.insert("recurrence".into(), json!(rec));
    }

    let guests = clean_attendees(&d.attendees)?;
    let wanted: HashSet<String> = guests.iter().map(|e| e.to_ascii_lowercase()).collect();
    let reference: HashSet<String> = match base {
        Some(b) => clean_attendees(&b.attendees)?
            .iter()
            .map(|e| e.to_ascii_lowercase())
            .collect(),
        None => existing
            .attendees
            .iter()
            .filter(|a| !a.is_self)
            .map(|a| a.email.to_ascii_lowercase())
            .collect(),
    };
    let change = GuestChange {
        added: guests
            .iter()
            .filter(|e| !reference.contains(&e.to_ascii_lowercase()))
            .cloned()
            .collect(),
        removed: reference.difference(&wanted).cloned().collect(),
    };
    let guests = (!change.added.is_empty() || !change.removed.is_empty()).then_some(change);

    let wanted_rem = sorted_reminders(&d.reminder_minutes);
    let rem_changed = match base {
        Some(b) => wanted_rem != sorted_reminders(&b.reminder_minutes),
        None => {
            let mut existing_rem = existing.reminder_minutes.clone();
            existing_rem.sort_unstable();
            wanted_rem.as_ref() != Some(&existing_rem)
        }
    };
    if rem_changed {
        o.insert("reminders".into(), reminders_json(&d.reminder_minutes));
    }

    let mut body = Value::Object(o);
    let conference = d.add_meet && existing.meet_url.is_none();
    if conference {
        add_meet_request(&mut body);
    }
    Ok(PatchBody {
        body,
        conference,
        guests,
    })
}

/// The attendee array to PATCH: the live (just fetched) list with removed guests dropped and new ones
/// appended. Every kept entry is echoed exactly as Google returned it (responseStatus, comment,
/// additionalGuests, resource, …); the organizer's and the user's own entries are never removed.
pub fn apply_guest_change(live_event: &Value, change: &GuestChange) -> AppResult<Value> {
    if live_event.get("attendeesOmitted").and_then(Value::as_bool) == Some(true) {
        return Err(AppError::Invalid(
            "Google only shares part of this event's guest list, so guests can't be changed here."
                .into(),
        ));
    }
    let email_of = |a: &Value| {
        a.get("email")
            .and_then(Value::as_str)
            .map(str::to_ascii_lowercase)
    };
    let flag = |a: &Value, k: &str| a.get(k).and_then(Value::as_bool) == Some(true);
    let mut out: Vec<Value> = live_event
        .get("attendees")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default()
        .into_iter()
        .filter(|a| {
            flag(a, "self")
                || flag(a, "organizer")
                || !email_of(a).is_some_and(|e| change.removed.contains(&e))
        })
        .collect();
    let present: HashSet<String> = out.iter().filter_map(email_of).collect();
    for e in &change.added {
        if !present.contains(&e.to_ascii_lowercase()) {
            out.push(json!({ "email": e }));
        }
    }
    Ok(Value::Array(out))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn ctx() -> EventContext<'static> {
        EventContext {
            calendar_id: "cal-1",
            account_id: "acc-1",
            default_reminders: &[10, 30],
        }
    }

    fn parse(v: Value) -> GEvent {
        serde_json::from_value(v).unwrap()
    }

    #[test]
    fn maps_timed_event_with_meet_and_attendees() {
        let g = parse(json!({
            "kind": "calendar#event",
            "id": "abc123",
            "status": "confirmed",
            "htmlLink": "https://www.google.com/calendar/event?eid=abc",
            "created": "2026-11-20T10:00:00.000Z",
            "updated": "2026-11-21T09:30:12.345Z",
            "summary": "Design review",
            "description": "Walk through the week view",
            "location": "Room 4",
            "colorId": "5",
            "creator": {"email": "me@example.com", "self": true},
            "organizer": {"email": "lead@example.com", "displayName": "Lead"},
            "start": {"dateTime": "2026-12-01T14:00:00-08:00", "timeZone": "America/Los_Angeles"},
            "end": {"dateTime": "2026-12-01T15:00:00-08:00", "timeZone": "America/Los_Angeles"},
            "attendees": [
                {"email": "lead@example.com", "organizer": true, "responseStatus": "accepted", "displayName": "Lead"},
                {"email": "me@example.com", "self": true, "responseStatus": "tentative"},
                {"email": "opt@example.com", "optional": true, "responseStatus": "needsAction"},
                {"email": "x@example.com", "responseStatus": "declined"}
            ],
            "conferenceData": {
                "entryPoints": [
                    {"entryPointType": "phone", "uri": "tel:+1-555"},
                    {"entryPointType": "video", "uri": "https://meet.google.com/abc-defg-hij"}
                ],
                "conferenceSolution": {"key": {"type": "hangoutsMeet"}}
            },
            "reminders": {"useDefault": false, "overrides": [{"method": "popup", "minutes": 15}, {"method": "email", "minutes": 5}]}
        }));
        let e = map_event(&g, &ctx(), None).unwrap();
        assert_eq!(e.id, "cal-1:abc123");
        assert_eq!(e.title, "Design review");
        assert!(!e.all_day);
        assert_eq!(
            DateTime::parse_from_rfc3339(&e.start).unwrap().timestamp(),
            DateTime::parse_from_rfc3339("2026-12-01T22:00:00Z")
                .unwrap()
                .timestamp()
        );
        assert_eq!(
            DateTime::parse_from_rfc3339(&e.end).unwrap().timestamp()
                - DateTime::parse_from_rfc3339(&e.start).unwrap().timestamp(),
            3600
        );
        assert_eq!(e.time_zone.as_deref(), Some("America/Los_Angeles"));
        assert_eq!(
            e.meet_url.as_deref(),
            Some("https://meet.google.com/abc-defg-hij")
        );
        assert_eq!(e.attendees.len(), 4);
        assert_eq!(e.self_response, Some(ResponseStatus::Tentative));
        assert!(e.attendees[0].organizer);
        assert!(e.attendees[2].optional);
        assert_eq!(e.attendees[3].response_status, ResponseStatus::Declined);
        assert_eq!(e.organizer_email.as_deref(), Some("lead@example.com"));
        assert_eq!(e.reminder_minutes, vec![5, 15]);
        assert_eq!(e.color.as_deref(), Some("#F6BF26"));
        assert_eq!(e.status, EventStatus::Confirmed);
        assert_eq!(
            e.updated.unwrap().timestamp_millis(),
            DateTime::parse_from_rfc3339("2026-11-21T09:30:12.345Z")
                .unwrap()
                .timestamp_millis()
        );
        assert_eq!(
            e.html_link.as_deref(),
            Some("https://www.google.com/calendar/event?eid=abc")
        );
    }

    #[test]
    fn maps_all_day_and_multi_day_events() {
        let one = parse(json!({
            "id": "allday1", "status": "confirmed", "summary": "Holiday",
            "start": {"date": "2026-12-25"}, "end": {"date": "2026-12-26"},
            "reminders": {"useDefault": true}
        }));
        let e = map_event(&one, &ctx(), None).unwrap();
        assert!(e.all_day);
        assert_eq!(
            (e.start.as_str(), e.end.as_str()),
            ("2026-12-25", "2026-12-26")
        );
        assert_eq!(
            e.reminder_minutes,
            vec![10, 30],
            "useDefault → calendar defaults"
        );
        assert_eq!(e.time_zone, None);
        assert_eq!(e.self_response, None);

        let multi = parse(json!({
            "id": "trip", "summary": "Offsite",
            "start": {"date": "2026-12-01"}, "end": {"date": "2026-12-04"}
        }));
        let e = map_event(&multi, &ctx(), None).unwrap();
        assert_eq!(
            (e.start.as_str(), e.end.as_str()),
            ("2026-12-01", "2026-12-04")
        );
        let (s, en) = db::event_range_ts(&e).unwrap();
        assert!(en - s >= 3 * 86_400 - 3600 && en - s <= 3 * 86_400 + 3600);
        assert_eq!(
            e.reminder_minutes,
            vec![10, 30],
            "missing reminders → defaults"
        );

        let multi_timed = parse(json!({
            "id": "redeye", "summary": "Flight",
            "start": {"dateTime": "2026-12-01T22:00:00Z"}, "end": {"dateTime": "2026-12-02T06:30:00Z"},
            "reminders": {"useDefault": false}
        }));
        let e = map_event(&multi_timed, &ctx(), None).unwrap();
        assert!(!e.all_day);
        assert!(e.reminder_minutes.is_empty(), "explicitly no reminders");
    }

    #[test]
    fn maps_cancelled_and_recurring_instances() {
        let stub = parse(json!({"id": "gone", "status": "cancelled"}));
        assert!(stub.is_cancelled());
        assert!(
            map_event(&stub, &ctx(), None).is_err(),
            "cancelled stubs have no times"
        );

        let cancelled_full = parse(json!({
            "id": "c2", "status": "cancelled", "summary": "Old",
            "start": {"dateTime": "2026-12-01T10:00:00Z"}, "end": {"dateTime": "2026-12-01T11:00:00Z"}
        }));
        assert_eq!(
            map_event(&cancelled_full, &ctx(), None).unwrap().status,
            EventStatus::Cancelled
        );

        let inst = parse(json!({
            "id": "weekly_20261201T170000Z",
            "status": "confirmed",
            "summary": "1:1",
            "recurringEventId": "weekly",
            "originalStartTime": {"dateTime": "2026-12-01T09:00:00-08:00", "timeZone": "America/Los_Angeles"},
            "start": {"dateTime": "2026-12-01T09:00:00-08:00", "timeZone": "America/Los_Angeles"},
            "end": {"dateTime": "2026-12-01T09:30:00-08:00", "timeZone": "America/Los_Angeles"},
            "hangoutLink": "https://meet.google.com/xyz-abcd-efg",
            "attendees": [{"email": "me@example.com", "self": true, "organizer": true, "responseStatus": "accepted"}]
        }));
        let series = vec!["RRULE:FREQ=WEEKLY;BYDAY=TU".to_string()];
        let e = map_event(&inst, &ctx(), Some(&series)).unwrap();
        assert_eq!(e.recurring_event_id.as_deref(), Some("weekly"));
        assert_eq!(e.recurrence, series);
        assert_eq!(
            e.meet_url.as_deref(),
            Some("https://meet.google.com/xyz-abcd-efg")
        );
        assert_eq!(e.self_response, Some(ResponseStatus::Accepted));

        let master = parse(json!({
            "id": "weekly", "summary": "1:1", "recurrence": ["RRULE:FREQ=WEEKLY;BYDAY=MO", "EXDATE:20261207T170000Z"],
            "start": {"dateTime": "2026-12-01T09:00:00-08:00"}, "end": {"dateTime": "2026-12-01T09:30:00-08:00"}
        }));
        let e = map_event(&master, &ctx(), Some(&series)).unwrap();
        assert_eq!(e.recurrence.len(), 2, "a master's own recurrence wins");

        let untitled = parse(
            json!({"id": "u", "start": {"date": "2026-12-01"}, "end": {"date": "2026-12-02"}, "colorId": "99"}),
        );
        let e = map_event(&untitled, &ctx(), None).unwrap();
        assert_eq!(e.title, "(No title)");
        assert_eq!(e.color, None);
    }

    #[test]
    fn maps_calendar_list_entries() {
        let c: GCalendarListEntry = serde_json::from_value(json!({
            "kind": "calendar#calendarListEntry",
            "id": "en.usa#holiday@group.v.calendar.google.com",
            "summary": "Holidays in United States",
            "summaryOverride": "US Holidays",
            "timeZone": "America/Los_Angeles",
            "colorId": "8",
            "backgroundColor": "#16a765",
            "foregroundColor": "#000000",
            "selected": true,
            "accessRole": "reader",
            "defaultReminders": []
        }))
        .unwrap();
        let m = map_calendar(&c);
        assert_eq!(m.name, "US Holidays");
        assert_eq!(m.google_color, "#16A765");
        assert_eq!(m.access_role, AccessRole::Reader);
        assert!(!m.primary);

        let p: GCalendarListEntry = serde_json::from_value(json!({
            "id": "me@example.com", "summary": "me@example.com", "backgroundColor": "#9FE1E7",
            "accessRole": "owner", "primary": true,
            "defaultReminders": [{"method": "popup", "minutes": 30}, {"method": "email", "minutes": 10}, {"method": "popup", "minutes": 30}]
        }))
        .unwrap();
        let m = map_calendar(&p);
        assert!(m.primary);
        assert_eq!(m.access_role, AccessRole::Owner);
        assert_eq!(m.default_reminders, vec![10, 30]);
    }

    #[test]
    fn colors() {
        assert_eq!(normalize_hex("#abc").as_deref(), Some("#AABBCC"));
        assert_eq!(normalize_hex("9fe1e7").as_deref(), Some("#9FE1E7"));
        assert_eq!(normalize_hex("#12345"), None);
        assert_eq!(normalize_hex("#GGGGGG"), None);
        assert_eq!(event_color_hex("1"), Some("#7986CB"));
        assert_eq!(event_color_hex("11"), Some("#D50000"));
        assert_eq!(event_color_hex("0"), None);
        assert_eq!(event_color_hex("12"), None);
    }

    fn draft() -> EventDraft {
        EventDraft {
            calendar_id: "cal-1".into(),
            title: "  Lunch ".into(),
            description: Some("".into()),
            location: Some("Cafe".into()),
            start: "2026-12-01T12:00:00-08:00".into(),
            end: "2026-12-01T13:00:00-08:00".into(),
            all_day: false,
            time_zone: Some("America/Los_Angeles".into()),
            recurrence: vec![],
            attendees: vec![" friend@example.com ".into(), "FRIEND@example.com".into()],
            add_meet: false,
            reminder_minutes: Some(vec![30, 10, 10]),
        }
    }

    #[test]
    fn insert_body_timed_and_all_day() {
        let b = draft_to_insert_body(&draft(), None).unwrap();
        assert_eq!(b["summary"], "Lunch");
        assert!(b.get("description").is_none());
        assert_eq!(b["location"], "Cafe");
        assert_eq!(b["start"]["dateTime"], "2026-12-01T12:00:00-08:00");
        assert_eq!(b["start"]["timeZone"], "America/Los_Angeles");
        assert!(b["start"].get("date").is_none());
        assert_eq!(b["attendees"], json!([{"email": "friend@example.com"}]));
        assert_eq!(
            b["reminders"],
            json!({"useDefault": false, "overrides": [{"method": "popup", "minutes": 10}, {"method": "popup", "minutes": 30}]})
        );
        assert!(b.get("recurrence").is_none());
        assert!(b.get("conferenceData").is_none());

        let mut d = draft();
        d.all_day = true;
        d.start = "2026-12-24".into();
        d.end = "2026-12-26".into();
        d.recurrence = vec!["RRULE:FREQ=YEARLY".into()];
        d.reminder_minutes = None;
        d.attendees = vec![];
        let b = draft_to_insert_body(&d, None).unwrap();
        assert_eq!(b["start"], json!({"date": "2026-12-24"}));
        assert_eq!(b["end"], json!({"date": "2026-12-26"}));
        assert_eq!(b["recurrence"], json!(["RRULE:FREQ=YEARLY"]));
        assert_eq!(b["reminders"], json!({"useDefault": true}));
        assert!(b.get("attendees").is_none());

        let mut meet = b.clone();
        add_meet_request(&mut meet);
        assert_eq!(
            meet["conferenceData"]["createRequest"]["conferenceSolutionKey"]["type"],
            "hangoutsMeet"
        );
        assert_eq!(
            meet["conferenceData"]["createRequest"]["requestId"]
                .as_str()
                .unwrap()
                .len(),
            36
        );

        let mut bad = draft();
        bad.end = "2026-12-01T11:00:00-08:00".into();
        assert!(matches!(
            draft_to_insert_body(&bad, None),
            Err(AppError::Invalid(_))
        ));
        let mut bad = draft();
        bad.attendees = vec!["not an email".into()];
        assert!(matches!(
            draft_to_insert_body(&bad, None),
            Err(AppError::Invalid(_))
        ));
        let mut bad = draft();
        bad.all_day = true;
        bad.start = "2026-12-01".into();
        bad.end = "2026-12-01".into();
        assert!(draft_to_insert_body(&bad, None).is_err());
    }

    fn existing() -> CalendarEvent {
        let g = parse(json!({
            "id": "ev1", "summary": "Lunch", "location": "Cafe",
            "start": {"dateTime": "2026-12-01T12:00:00-08:00", "timeZone": "America/Los_Angeles"},
            "end": {"dateTime": "2026-12-01T13:00:00-08:00", "timeZone": "America/Los_Angeles"},
            "organizer": {"email": "me@example.com", "self": true},
            "attendees": [
                {"email": "me@example.com", "self": true, "organizer": true, "responseStatus": "accepted"},
                {"email": "friend@example.com", "displayName": "Friend", "responseStatus": "accepted"},
                {"email": "old@example.com", "responseStatus": "declined"}
            ],
            "reminders": {"useDefault": false, "overrides": [{"method": "popup", "minutes": 10}, {"method": "popup", "minutes": 30}]}
        }));
        map_event(&g, &ctx(), None).unwrap()
    }

    #[test]
    fn patch_body_contains_only_changes() {
        let ex = existing();
        let mut d = draft();
        d.attendees = vec!["friend@example.com".into(), "old@example.com".into()];
        let p = draft_to_patch_body(&d, &ex, None, None).unwrap();
        assert_eq!(p.body, json!({}), "nothing changed → empty patch");
        assert!(p.is_empty());
        assert!(!p.conference);

        // Move one hour later (same instant expressed in UTC must not count as a change).
        let mut same = d.clone();
        same.start = "2026-12-01T20:00:00Z".into();
        same.end = "2026-12-01T21:00:00Z".into();
        assert!(draft_to_patch_body(&same, &ex, None, None)
            .unwrap()
            .is_empty());

        let mut moved = d.clone();
        moved.start = "2026-12-01T13:00:00-08:00".into();
        moved.end = "2026-12-01T14:00:00-08:00".into();
        let p = draft_to_patch_body(&moved, &ex, None, None).unwrap();
        assert_eq!(
            p.body["start"],
            json!({"dateTime": "2026-12-01T13:00:00-08:00", "timeZone": "America/Los_Angeles", "date": null})
        );
        assert!(p.body.get("attendees").is_none());
        assert!(p.guests.is_none());
        assert!(p.body.get("summary").is_none());

        // Guest list change: only the diff is reported; the list itself is built from live data.
        let mut guests = d.clone();
        guests.attendees = vec!["friend@example.com".into(), "new@example.com".into()];
        guests.title = "Team lunch".into();
        guests.add_meet = true;
        let p = draft_to_patch_body(&guests, &ex, None, None).unwrap();
        assert_eq!(p.body["summary"], "Team lunch");
        assert!(p.body.get("attendees").is_none());
        assert_eq!(
            p.guests,
            Some(GuestChange {
                added: vec!["new@example.com".into()],
                removed: ["old@example.com".to_string()].into()
            })
        );
        assert!(p.conference);
        assert!(p.body["conferenceData"]["createRequest"].is_object());

        // Switch to all-day, clear location, default reminders.
        let mut allday = d.clone();
        allday.all_day = true;
        allday.start = "2026-12-01".into();
        allday.end = "2026-12-02".into();
        allday.location = None;
        allday.reminder_minutes = None;
        let p = draft_to_patch_body(&allday, &ex, None, None).unwrap();
        assert_eq!(
            p.body["start"],
            json!({"date": "2026-12-01", "dateTime": null, "timeZone": null})
        );
        assert_eq!(p.body["location"], "");
        assert_eq!(p.body["reminders"], json!({"useDefault": true}));
    }

    #[test]
    fn patch_with_base_sends_only_what_the_user_changed() {
        // The cache already has a remote change (new guest + new title) the open editor never saw.
        let mut ex = existing();
        ex.title = "Lunch (moved to Friday)".into();
        ex.attendees.push(Attendee {
            email: "added-elsewhere@example.com".into(),
            name: None,
            response_status: ResponseStatus::NeedsAction,
            organizer: false,
            is_self: false,
            optional: false,
        });
        let mut base = draft();
        base.title = "Lunch".into();
        base.attendees = vec!["friend@example.com".into(), "old@example.com".into()];

        // A plain drag: only the times differ from the base → only times are sent.
        let mut dragged = base.clone();
        dragged.start = "2026-12-01T15:00:00-08:00".into();
        dragged.end = "2026-12-01T16:00:00-08:00".into();
        let p = draft_to_patch_body(&dragged, &ex, Some(&base), None).unwrap();
        assert!(
            p.guests.is_none(),
            "the remotely added guest must not be removed"
        );
        assert!(
            p.body.get("summary").is_none(),
            "the remote title must not be reverted"
        );
        assert!(p.body.get("reminders").is_none());
        assert!(p.body.get("start").is_some());

        // Without the base, the stale editor list would remove the remotely added guest.
        let p = draft_to_patch_body(&dragged, &ex, None, None).unwrap();
        assert!(p
            .guests
            .unwrap()
            .removed
            .contains("added-elsewhere@example.com"));

        // Removing a guest in the editor is a diff against the base.
        let mut removed = base.clone();
        removed.attendees = vec!["friend@example.com".into()];
        let p = draft_to_patch_body(&removed, &ex, Some(&base), None).unwrap();
        assert_eq!(
            p.guests,
            Some(GuestChange {
                added: vec![],
                removed: ["old@example.com".to_string()].into()
            })
        );
        assert!(p.body.get("start").is_none());
    }

    #[test]
    fn guest_changes_apply_to_the_live_list() {
        let live = json!({
            "etag": "\"123\"",
            "attendees": [
                {"email": "me@example.com", "self": true, "organizer": true, "responseStatus": "accepted"},
                {"email": "friend@example.com", "responseStatus": "accepted", "comment": "see you"},
                {"email": "old@example.com", "responseStatus": "declined"},
                {"email": "late@example.com", "responseStatus": "tentative", "additionalGuests": 1}
            ]
        });
        let change = GuestChange {
            added: vec!["New@example.com".into(), "FRIEND@example.com".into()],
            removed: ["old@example.com".to_string(), "me@example.com".to_string()].into(),
        };
        let list = apply_guest_change(&live, &change).unwrap();
        assert_eq!(
            list,
            json!([
                {"email": "me@example.com", "self": true, "organizer": true, "responseStatus": "accepted"},
                {"email": "friend@example.com", "responseStatus": "accepted", "comment": "see you"},
                {"email": "late@example.com", "responseStatus": "tentative", "additionalGuests": 1},
                {"email": "New@example.com"}
            ])
        );
        let omitted = json!({"attendeesOmitted": true, "attendees": []});
        assert!(matches!(
            apply_guest_change(&omitted, &change),
            Err(AppError::Invalid(_))
        ));
        assert_eq!(
            apply_guest_change(&json!({}), &change).unwrap(),
            json!([{"email": "New@example.com"}, {"email": "FRIEND@example.com"}])
        );
    }

    #[test]
    fn patch_body_never_sends_recurrence_for_instances() {
        let mut inst = existing();
        inst.recurring_event_id = Some("series".into());
        inst.recurrence = vec!["RRULE:FREQ=WEEKLY;BYDAY=TU".into()];
        let mut d = draft();
        d.attendees = vec!["friend@example.com".into(), "old@example.com".into()];

        // Moving an occurrence to another day re-derives BYDAY in the composer: not a Repeat change.
        d.recurrence = vec!["RRULE:FREQ=WEEKLY;BYDAY=WE".into()];
        let p = draft_to_patch_body(&d, &inst, None, None).unwrap();
        assert!(p.body.get("recurrence").is_none());

        // A real Repeat change on an occurrence is refused instead of silently dropped.
        for rec in [
            vec![],
            vec!["RRULE:FREQ=DAILY".to_string()],
            vec!["RRULE:FREQ=WEEKLY;BYDAY=MO,TU,WE,TH,FR".to_string()],
        ] {
            d.recurrence = rec;
            assert!(
                matches!(
                    draft_to_patch_body(&d, &inst, None, None),
                    Err(AppError::Invalid(_))
                ),
                "{:?}",
                d.recurrence
            );
        }

        d.recurrence = vec!["RRULE:FREQ=WEEKLY".into()];
        let mut single = existing();
        single.recurrence = vec![];
        let p = draft_to_patch_body(&d, &single, None, None).unwrap();
        assert_eq!(p.body["recurrence"], json!(["RRULE:FREQ=WEEKLY"]));
        assert_eq!(
            p.body["start"]["timeZone"], "America/Los_Angeles",
            "recurring events need a time zone"
        );
    }

    #[test]
    fn classifies_errors() {
        let rate = r#"{"error":{"code":403,"message":"Rate Limit Exceeded","errors":[{"domain":"usageLimits","reason":"rateLimitExceeded","message":"Rate Limit Exceeded"}]}}"#;
        assert_eq!(
            classify(403, rate),
            Failure::Retryable(403, "Rate Limit Exceeded".into())
        );
        let forbidden =
            r#"{"error":{"code":403,"message":"Forbidden","errors":[{"reason":"forbidden"}]}}"#;
        assert_eq!(
            classify(403, forbidden),
            Failure::Other(403, "Forbidden".into())
        );
        assert_eq!(
            classify(429, ""),
            Failure::Retryable(429, "Too Many Requests".into())
        );
        assert_eq!(classify(401, "{}"), Failure::Unauthorized);
        assert_eq!(
            classify(410, r#"{"error":{"message":"Resource has been deleted"}}"#),
            Failure::NotFound("Resource has been deleted".into())
        );
        assert_eq!(
            classify(404, "not json"),
            Failure::NotFound("Not Found".into())
        );
        assert_eq!(
            classify(400, r#"{"error":{"message":"Invalid start time."}}"#),
            Failure::Other(400, "Invalid start time.".into())
        );
        assert!(matches!(classify(503, ""), Failure::Retryable(503, _)));
    }

    #[test]
    fn urls_encode_calendar_ids() {
        let base = Url::parse(API_BASE).unwrap();
        let url = build_url(
            &base,
            &[
                "calendars",
                "en.usa#holiday@group.v.calendar.google.com",
                "events",
                "a/b",
            ],
            &[
                ("timeMin", "2026-09-01T07:00:00Z"),
                ("singleEvents", "true"),
            ],
        )
        .unwrap();
        assert_eq!(
            url.as_str(),
            "https://www.googleapis.com/calendar/v3/calendars/en.usa%23holiday@group.v.calendar.google.com/events/a%2Fb\
             ?timeMin=2026-09-01T07%3A00%3A00Z&singleEvents=true"
        );
    }

    // ------------------------------------------------------------------ HTTP behaviour (fake server)

    use std::sync::Mutex as StdMutex;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};

    /// Scripted HTTP/1.1 server: answers each connection with the next (status, body) and records
    /// "<METHOD> <path?query>" plus the Authorization header.
    async fn fake_google(
        script: Vec<(u16, &'static str)>,
    ) -> (String, Arc<StdMutex<Vec<(String, String)>>>) {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let base = format!("http://{}/calendar/v3", listener.local_addr().unwrap());
        let seen = Arc::new(StdMutex::new(Vec::new()));
        let log = seen.clone();
        tokio::spawn(async move {
            for (status, body) in script {
                let Ok((mut sock, _)) = listener.accept().await else {
                    return;
                };
                let mut buf = Vec::new();
                let mut chunk = [0u8; 4096];
                loop {
                    let n = sock.read(&mut chunk).await.unwrap_or(0);
                    if n == 0 {
                        break;
                    }
                    buf.extend_from_slice(&chunk[..n]);
                    if let Some(pos) = buf.windows(4).position(|w| w == b"\r\n\r\n") {
                        let head = String::from_utf8_lossy(&buf[..pos]).to_string();
                        let len = head
                            .lines()
                            .find_map(|l| {
                                l.to_ascii_lowercase()
                                    .strip_prefix("content-length:")
                                    .map(|v| v.trim().parse::<usize>().unwrap_or(0))
                            })
                            .unwrap_or(0);
                        if buf.len() >= pos + 4 + len {
                            break;
                        }
                    }
                }
                let head = String::from_utf8_lossy(&buf).to_string();
                let line = head.lines().next().unwrap_or_default();
                let mut parts = line.split(' ');
                let req = format!(
                    "{} {}",
                    parts.next().unwrap_or(""),
                    parts.next().unwrap_or("")
                );
                let auth = head
                    .lines()
                    .find_map(|l| {
                        l.strip_prefix("authorization: ")
                            .or_else(|| l.strip_prefix("Authorization: "))
                    })
                    .unwrap_or_default()
                    .to_string();
                log.lock().unwrap().push((req, auth));
                let resp = format!(
                    "HTTP/1.1 {status} X\r\ncontent-type: application/json\r\ncontent-length: {}\r\nconnection: close\r\n\r\n{body}",
                    body.len()
                );
                let _ = sock.write_all(resp.as_bytes()).await;
                let _ = sock.shutdown().await;
            }
        });
        (base, seen)
    }

    async fn client(base: &str) -> GoogleClient {
        let http = reqwest::Client::builder().build().unwrap();
        // No OAuth config: only the seeded token is available, a refresh yields MissingCredentials.
        let tokens = Arc::new(TokenManager::new(None, http.clone()));
        tokens
            .seed(
                "acc",
                "tok-1".into(),
                Utc::now() + chrono::Duration::hours(1),
            )
            .await;
        GoogleClient::with_base(http, tokens, base)
    }

    #[tokio::test]
    async fn paginates_events_with_query_and_bearer() {
        let (base, seen) = fake_google(vec![
            (200, r#"{"items":[{"id":"a","start":{"date":"2026-12-01"},"end":{"date":"2026-12-02"}}],"nextPageToken":"p2"}"#),
            (200, r#"{"items":[{"id":"b","status":"cancelled"}]}"#),
        ])
        .await;
        let c = client(&base).await;
        let q = EventsQuery {
            time_min: Some("2026-09-01T07:00:00Z".parse().unwrap()),
            time_max: Some("2028-01-01T08:00:00Z".parse().unwrap()),
            updated_min: None,
            show_deleted: true,
            single_events: true,
        };
        let items = c
            .events_list("acc", "team#x@group.calendar.google.com", &q)
            .await
            .unwrap();
        assert_eq!(
            items.iter().map(|e| e.id.as_str()).collect::<Vec<_>>(),
            vec!["a", "b"]
        );
        assert!(items[1].is_cancelled());
        let seen = seen.lock().unwrap().clone();
        assert_eq!(seen.len(), 2);
        assert!(seen[0].0.starts_with("GET /calendar/v3/calendars/team%23x@group.calendar.google.com/events?singleEvents=true&maxResults=2500&showDeleted=true&timeMin=2026-09-01T07%3A00%3A00Z&timeMax=2028-01-01T08%3A00%3A00Z"), "{}", seen[0].0);
        assert!(!seen[0].0.contains("pageToken"));
        assert!(seen[1].0.ends_with("&pageToken=p2"), "{}", seen[1].0);
        assert_eq!(seen[0].1, "Bearer tok-1");
    }

    #[tokio::test]
    async fn retries_rate_limits_then_succeeds() {
        let rate = r#"{"error":{"code":403,"message":"Rate Limit Exceeded","errors":[{"reason":"userRateLimitExceeded"}]}}"#;
        let (base, seen) = fake_google(vec![
            (429, "{}"),
            (403, rate),
            (
                200,
                r#"{"items":[{"id":"me@example.com","primary":true,"accessRole":"owner"}]}"#,
            ),
        ])
        .await;
        let c = client(&base).await;
        let cals = c.calendar_list("acc").await.unwrap();
        assert_eq!(cals.len(), 1);
        assert_eq!(seen.lock().unwrap().len(), 3);
    }

    #[tokio::test]
    async fn gives_up_after_three_rate_limited_attempts() {
        let (base, seen) = fake_google(vec![
            (503, "{}"),
            (503, "{}"),
            (503, r#"{"error":{"message":"Backend Error"}}"#),
            (200, "{}"),
        ])
        .await;
        let c = client(&base).await;
        let err = c.events_get("acc", "primary", "x").await.unwrap_err();
        assert!(
            matches!(err, AppError::Google { status: 503, ref message } if message == "Backend Error"),
            "{err:?}"
        );
        assert_eq!(seen.lock().unwrap().len(), 3);
    }

    #[tokio::test]
    async fn maps_not_found_and_other_errors() {
        let (base, _) = fake_google(vec![
            (410, r#"{"error":{"message":"Resource has been deleted"}}"#),
            (
                400,
                r#"{"error":{"code":400,"message":"The specified time range is empty."}}"#,
            ),
            (204, ""),
        ])
        .await;
        let c = client(&base).await;
        assert!(matches!(
            c.events_get("acc", "primary", "gone").await,
            Err(AppError::NotFound(_))
        ));
        match c
            .events_patch(
                "acc",
                "primary",
                "e",
                &json!({"summary": "x"}),
                false,
                true,
                None,
            )
            .await
        {
            Err(AppError::Google {
                status: 400,
                message,
            }) => assert_eq!(message, "The specified time range is empty."),
            other => panic!("unexpected {other:?}"),
        }
        c.events_delete("acc", "primary", "e").await.unwrap();
    }

    #[tokio::test]
    async fn unauthorized_invalidates_token_and_retries_once() {
        let (base, seen) = fake_google(vec![
            (
                401,
                r#"{"error":{"code":401,"message":"Invalid Credentials"}}"#,
            ),
            (200, "{}"),
        ])
        .await;
        let c = client(&base).await;
        // After the 401 the cached token is dropped; without OAuth config the refresh can't happen,
        // which proves the retry asked the TokenManager for a fresh token instead of reusing the old one.
        let err = c.events_get("acc", "primary", "x").await.unwrap_err();
        assert!(matches!(err, AppError::MissingCredentials), "{err:?}");
        assert_eq!(seen.lock().unwrap().len(), 1);
    }

    #[tokio::test]
    async fn insert_with_meet_sets_conference_params() {
        let (base, seen) = fake_google(vec![(
            200,
            r#"{"id":"new1","start":{"dateTime":"2026-12-01T10:00:00Z"},"end":{"dateTime":"2026-12-01T11:00:00Z"},"hangoutLink":"https://meet.google.com/aaa-bbbb-ccc"}"#,
        )])
        .await;
        let c = client(&base).await;
        let g = c
            .events_insert("acc", "primary", &json!({"summary": "x"}), true, true)
            .await
            .unwrap();
        assert_eq!(
            g.hangout_link.as_deref(),
            Some("https://meet.google.com/aaa-bbbb-ccc")
        );
        let req = seen.lock().unwrap()[0].0.clone();
        assert_eq!(
            req,
            "POST /calendar/v3/calendars/primary/events?conferenceDataVersion=1&sendUpdates=all"
        );
    }

    #[tokio::test]
    async fn plain_post_is_not_repeated_after_a_server_error() {
        let (base, seen) = fake_google(vec![
            (503, r#"{"error":{"message":"Backend Error"}}"#),
            (200, "{}"),
        ])
        .await;
        let c = client(&base).await;
        let url = Url::parse(&format!("{base}/calendars/primary/events")).unwrap();
        let err = c
            .send(
                "acc",
                Method::POST,
                url,
                Some(&json!({})),
                SendOpts::default(),
            )
            .await
            .unwrap_err();
        assert!(
            matches!(err, AppError::Google { status: 503, .. }),
            "{err:?}"
        );
        assert_eq!(
            seen.lock().unwrap().len(),
            1,
            "the write may have been applied: no blind retry"
        );
    }

    #[tokio::test]
    async fn insert_retry_after_applied_write_returns_the_event_once() {
        // 1st attempt: applied but answered 503; retry: 409 duplicate (same client id); then the GET.
        let (base, seen) = fake_google(vec![
            (503, "{}"),
            (409, r#"{"error":{"code":409,"message":"The requested identifier already exists.","errors":[{"reason":"duplicate"}]}}"#),
            (200, r#"{"id":"x","summary":"Lunch","start":{"dateTime":"2026-12-01T10:00:00Z"},"end":{"dateTime":"2026-12-01T11:00:00Z"}}"#),
        ])
        .await;
        let c = client(&base).await;
        let g = c
            .events_insert("acc", "primary", &json!({"summary": "Lunch"}), false, true)
            .await
            .unwrap();
        assert_eq!(g.summary.as_deref(), Some("Lunch"));
        let seen = seen.lock().unwrap().clone();
        assert_eq!(seen.len(), 3);
        assert!(seen[0].0.starts_with("POST ") && seen[1].0.starts_with("POST "));
        let id = seen[2]
            .0
            .strip_prefix("GET /calendar/v3/calendars/primary/events/")
            .unwrap();
        assert_eq!(id.len(), 32);
        assert!(
            id.chars()
                .all(|c| c.is_ascii_digit() || ('a'..='v').contains(&c)),
            "base32hex id: {id}"
        );

        let mut body = json!({"summary": "x"});
        let first = ensure_event_id(&mut body);
        assert_eq!(ensure_event_id(&mut body), first, "an existing id is kept");
    }

    #[tokio::test]
    async fn move_retry_after_applied_move_finds_the_event_in_the_destination() {
        let (base, seen) = fake_google(vec![
            (503, "{}"),
            (404, r#"{"error":{"message":"Not Found"}}"#),
            (200, r#"{"id":"ev1","start":{"dateTime":"2026-12-01T10:00:00Z"},"end":{"dateTime":"2026-12-01T11:00:00Z"}}"#),
        ])
        .await;
        let c = client(&base).await;
        let g = c.events_move("acc", "src", "ev1", "dst").await.unwrap();
        assert_eq!(g.id, "ev1");
        assert_eq!(
            seen.lock().unwrap()[2].0,
            "GET /calendar/v3/calendars/dst/events/ev1"
        );
    }
}
