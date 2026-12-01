//! Google OAuth 2.0 for installed apps: system browser + loopback redirect + PKCE (S256) + state.
//! OWNER: auth agent.
//!
//! Flow:
//!   1. `SignInFlow::begin(cfg, http)` binds a TcpListener on 127.0.0.1:0, builds the auth URL
//!      (https://accounts.google.com/o/oauth2/v2/auth) with response_type=code, client_id,
//!      redirect_uri=http://127.0.0.1:<port>, scope=SCOPES joined by space, code_challenge(S256),
//!      state (random), access_type=offline, prompt=consent (guarantees a refresh_token),
//!      include_granted_scopes=true. Spawns a task that accepts loopback requests, ignores
//!      unrelated paths (e.g. /favicon.ico), validates `state`, handles `error=access_denied`
//!      (→ AppError::Cancelled), exchanges the code at https://oauth2.googleapis.com/token, fetches the
//!      profile from https://openidconnect.googleapis.com/v1/userinfo, then answers the browser with a
//!      small branded HTML page ("Almost done — return to Calenvyx" / error page). Waiting for the
//!      redirect times out after 10 minutes.
//!   2. The caller opens `auth_url` in the browser (commands.rs does this via tauri-plugin-opener).
//!   3. `flow.wait().await` resolves with SignInOutcome, or AppError::Cancelled / Timeout / OAuth.
//!      `flow.cancel_handle()` returns a handle whose `.cancel()` aborts the wait (→ Cancelled) and
//!      closes the listener.
//!
//! Implementation notes:
//!   * The flow runs in its own tokio task from `begin` on, so the browser gets its answer (and the code is
//!     exchanged) even before anyone calls `wait()`; `wait()` just collects the task's result.
//!   * Dropping a `SignInFlow` without waiting, or dropping the `wait()` future, cancels the flow and frees
//!     the port.
//!   * A callback with a missing/mismatched `state` is answered with an error page and ignored (the flow
//!     keeps waiting for the genuine redirect).
//!   * The browser is answered only after the code exchange, so it can show the real outcome (including
//!     "Calendar access wasn't granted"). The success page deliberately doesn't say "connected": the
//!     caller still has to save the account (Keychain + DB), which can fail.
//!   * Once the genuine callback (valid state + code) has arrived, cancel/timeout no longer abort the
//!     flow mid-exchange (that would drop tokens Google already issued). The exchange runs to the end; if
//!     the flow was cancelled meanwhile, the new grant is revoked and the result is AppError::Cancelled.
//!   * Any failure after the code exchange (e.g. the userinfo request) revokes the new grant, so no
//!     orphaned refresh token is left behind at Google.
//!   * The loopback listener reads at most MAX_LOOPBACK_READERS connections at once (oldest evicted), so
//!     a local process flooding the port can't exhaust the app's file descriptors.
//!   * Secrets (tokens, codes, verifier, client secret, the auth URL query) are never logged.
use crate::config::OAuthConfig;
use crate::error::{AppError, AppResult};
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use base64::Engine as _;
use chrono::{DateTime, Utc};
use rand::Rng;
use serde::Deserialize;
use sha2::{Digest, Sha256};
use std::collections::{HashMap, VecDeque};
use std::net::Ipv4Addr;
use std::sync::Arc;
use std::time::Duration;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::{mpsc, watch};
use tokio::task::{AbortHandle, JoinHandle, JoinSet};

pub const SCOPES: &[&str] = &[
    "openid",
    "email",
    "profile",
    "https://www.googleapis.com/auth/calendar",
];

/// The scope Calenvyx can't work without (users can untick it on Google's granular consent screen).
pub const CALENDAR_SCOPE: &str = "https://www.googleapis.com/auth/calendar";

const CALENDAR_NOT_GRANTED: &str =
    "Calendar access wasn't granted. Click Try again, and on Google's permissions screen tick \"See, edit, share and permanently delete all the calendars you can access using Google Calendar\" (or \"Select all\") before clicking Continue.";

/// The browser part of the sign-in (until Google's redirect arrives) must finish within this.
const SIGN_IN_TIMEOUT: Duration = Duration::from_secs(10 * 60);
/// Per-request timeout for calls to Google's OAuth endpoints.
const HTTP_TIMEOUT: Duration = Duration::from_secs(30);
const REVOKE_TIMEOUT: Duration = Duration::from_secs(10);
/// How long a loopback connection may take to send its request head (browsers open idle preconnects;
/// when one is closed, the browser just retries the request on a fresh connection).
const REQUEST_READ_TIMEOUT: Duration = Duration::from_secs(10);
/// Max loopback connections being read at once; beyond that the oldest one is dropped, so a flood of
/// idle connections can neither exhaust file descriptors nor keep a fresh browser callback from being read.
const MAX_LOOPBACK_READERS: usize = 32;
const RESPONSE_WRITE_TIMEOUT: Duration = Duration::from_secs(5);
const MAX_REQUEST_HEAD: usize = 16 * 1024;
const PKCE_VERIFIER_LEN: usize = 64;
const DEFAULT_EXPIRES_IN_SECS: i64 = 3600;

/// Google OAuth endpoints. Injectable so tests can run the whole flow against a local fake server.
#[derive(Debug, Clone)]
pub(crate) struct Endpoints {
    pub auth: String,
    pub token: String,
    pub userinfo: String,
    pub revoke: String,
}

impl Default for Endpoints {
    fn default() -> Self {
        Endpoints {
            auth: "https://accounts.google.com/o/oauth2/v2/auth".into(),
            token: "https://oauth2.googleapis.com/token".into(),
            userinfo: "https://openidconnect.googleapis.com/v1/userinfo".into(),
            revoke: "https://oauth2.googleapis.com/revoke".into(),
        }
    }
}

#[derive(Debug, Clone)]
pub struct SignInOutcome {
    pub access_token: String,
    pub access_expires_at: DateTime<Utc>,
    /// Always Some with prompt=consent; treat None as an OAuth error.
    pub refresh_token: String,
    pub granted_scopes: Vec<String>,
    /// OpenID `sub` — stable Google account id (used to detect re-connecting the same account).
    pub google_sub: String,
    pub email: String,
    pub name: Option<String>,
    pub picture_url: Option<String>,
    pub hosted_domain: Option<String>,
}

pub struct SignInFlow {
    pub auth_url: String,
    cancel: CancelHandle,
    /// Some until `wait()` takes it; Drop cancels the flow when it was never waited on.
    task: Option<JoinHandle<AppResult<SignInOutcome>>>,
    port: u16,
}

impl std::fmt::Debug for SignInFlow {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        // auth_url carries state + code_challenge: keep it out of debug output.
        f.debug_struct("SignInFlow")
            .field("port", &self.port)
            .finish_non_exhaustive()
    }
}

#[derive(Clone)]
pub struct CancelHandle {
    tx: Arc<watch::Sender<bool>>,
}

impl std::fmt::Debug for CancelHandle {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("CancelHandle")
            .field("cancelled", &self.is_cancelled())
            .finish()
    }
}

impl CancelHandle {
    pub fn cancel(&self) {
        if !self.tx.send_replace(true) {
            log::info!("OAuth: sign-in cancelled");
        }
    }

    pub fn is_cancelled(&self) -> bool {
        *self.tx.borrow()
    }
}

impl SignInFlow {
    pub async fn begin(cfg: OAuthConfig, http: reqwest::Client) -> AppResult<SignInFlow> {
        Self::begin_with(cfg, http, Endpoints::default(), SIGN_IN_TIMEOUT).await
    }

    /// Like `begin`, but pre-selects a Google account in the chooser (`login_hint`), e.g. when
    /// reconnecting an account whose access expired.
    pub async fn begin_hinted(
        cfg: OAuthConfig,
        http: reqwest::Client,
        login_hint: Option<String>,
    ) -> AppResult<SignInFlow> {
        Self::begin_with_hint(cfg, http, Endpoints::default(), SIGN_IN_TIMEOUT, login_hint).await
    }

    pub(crate) async fn begin_with(
        cfg: OAuthConfig,
        http: reqwest::Client,
        endpoints: Endpoints,
        timeout: Duration,
    ) -> AppResult<SignInFlow> {
        Self::begin_with_hint(cfg, http, endpoints, timeout, None).await
    }

    pub(crate) async fn begin_with_hint(
        cfg: OAuthConfig,
        http: reqwest::Client,
        endpoints: Endpoints,
        timeout: Duration,
        login_hint: Option<String>,
    ) -> AppResult<SignInFlow> {
        let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, 0))
            .await
            .map_err(|e| {
                AppError::OAuth(format!("couldn't start the local sign-in listener ({e})"))
            })?;
        let port = listener
            .local_addr()
            .map_err(|e| {
                AppError::OAuth(format!("couldn't start the local sign-in listener ({e})"))
            })?
            .port();
        let redirect_uri = format!("http://127.0.0.1:{port}");
        let verifier = pkce_verifier();
        let state = random_state();
        let mut auth_url = build_auth_url(
            &endpoints.auth,
            &cfg.client_id,
            &redirect_uri,
            &pkce_challenge(&verifier),
            &state,
        )?;
        if let Some(hint) = login_hint
            .as_deref()
            .map(str::trim)
            .filter(|h| !h.is_empty())
        {
            let mut u = url::Url::parse(&auth_url)
                .map_err(|e| AppError::OAuth(format!("invalid authorization URL ({e})")))?;
            u.query_pairs_mut().append_pair("login_hint", hint);
            auth_url = u.into();
        }

        let (tx, rx) = watch::channel(false);
        let cancel = CancelHandle { tx: Arc::new(tx) };
        let ctx = FlowCtx {
            cfg,
            http,
            endpoints,
            redirect_uri,
            verifier,
            state,
        };
        let task = tokio::spawn(run_flow(listener, ctx, rx, timeout));
        log::info!("OAuth: sign-in started; waiting for Google's redirect on 127.0.0.1:{port}");
        Ok(SignInFlow {
            auth_url,
            cancel,
            task: Some(task),
            port,
        })
    }

    pub fn cancel_handle(&self) -> CancelHandle {
        self.cancel.clone()
    }

    /// Loopback port the flow listens on (for diagnostics).
    pub fn port(&self) -> u16 {
        self.port
    }

    pub async fn wait(mut self) -> AppResult<SignInOutcome> {
        let Some(task) = self.task.take() else {
            return Err(AppError::OAuth("this sign-in has already finished".into()));
        };
        // If this future is dropped mid-wait nobody can receive the result: stop the flow.
        let guard = CancelOnDrop(Some(self.cancel.clone()));
        let result = match task.await {
            Ok(r) => r,
            Err(e) if e.is_cancelled() => Err(AppError::Cancelled),
            Err(_) => Err(AppError::OAuth(
                "the sign-in task stopped unexpectedly".into(),
            )),
        };
        guard.disarm();
        result
    }
}

impl Drop for SignInFlow {
    fn drop(&mut self) {
        if self.task.is_some() {
            // Never waited on: free the port instead of lingering for the full timeout.
            self.cancel.tx.send_replace(true);
        }
    }
}

struct CancelOnDrop(Option<CancelHandle>);

impl CancelOnDrop {
    fn disarm(mut self) {
        self.0 = None;
    }
}

impl Drop for CancelOnDrop {
    fn drop(&mut self) {
        if let Some(h) = self.0.take() {
            h.cancel();
        }
    }
}

#[derive(Debug, Clone)]
pub struct RefreshedToken {
    pub access_token: String,
    pub expires_at: DateTime<Utc>,
}

/// POST https://oauth2.googleapis.com/token grant_type=refresh_token.
/// `invalid_grant` (revoked/expired) and `unauthorized_client` (token issued to a different OAuth client)
/// → AppError::ReauthRequired(account_id).
pub async fn refresh_access_token(
    cfg: &OAuthConfig,
    http: &reqwest::Client,
    account_id: &str,
    refresh_token: &str,
) -> AppResult<RefreshedToken> {
    refresh_access_token_at(
        &Endpoints::default().token,
        cfg,
        http,
        account_id,
        refresh_token,
    )
    .await
}

/// Best-effort POST https://oauth2.googleapis.com/revoke?token=... (errors are logged, not returned).
/// (The token is sent in the form body rather than the query string so it never appears in URLs.)
pub async fn revoke_token(http: &reqwest::Client, token: &str) {
    revoke_token_at(&Endpoints::default().revoke, http, token).await
}

// ───────────────────────────── PKCE / state ─────────────────────────────

const UNRESERVED: &[u8] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-._~";

/// RFC 7636 code verifier: 64 chars from the unreserved set (≈ 380 bits of entropy).
fn pkce_verifier() -> String {
    let mut rng = rand::thread_rng();
    (0..PKCE_VERIFIER_LEN)
        .map(|_| UNRESERVED[rng.gen_range(0..UNRESERVED.len())] as char)
        .collect()
}

/// S256 challenge: base64url-no-pad(SHA-256(verifier)).
fn pkce_challenge(verifier: &str) -> String {
    URL_SAFE_NO_PAD.encode(Sha256::digest(verifier.as_bytes()))
}

/// 32 random bytes, base64url without padding (43 chars).
fn random_state() -> String {
    let mut bytes = [0u8; 32];
    rand::thread_rng().fill(&mut bytes);
    URL_SAFE_NO_PAD.encode(bytes)
}

/// Constant-time comparison for the state parameter.
fn ct_eq(a: &str, b: &str) -> bool {
    let (a, b) = (a.as_bytes(), b.as_bytes());
    a.len() == b.len() && a.iter().zip(b).fold(0u8, |acc, (x, y)| acc | (x ^ y)) == 0
}

fn build_auth_url(
    auth_endpoint: &str,
    client_id: &str,
    redirect_uri: &str,
    challenge: &str,
    state: &str,
) -> AppResult<String> {
    let scope = SCOPES.join(" ");
    let url = url::Url::parse_with_params(
        auth_endpoint,
        &[
            ("response_type", "code"),
            ("client_id", client_id),
            ("redirect_uri", redirect_uri),
            ("scope", scope.as_str()),
            ("code_challenge", challenge),
            ("code_challenge_method", "S256"),
            ("state", state),
            ("access_type", "offline"),
            ("prompt", "consent"),
            ("include_granted_scopes", "true"),
        ],
    )
    .map_err(|e| AppError::OAuth(format!("invalid authorization endpoint ({e})")))?;
    Ok(url.into())
}

// ───────────────────────────── loopback server ─────────────────────────────

struct FlowCtx {
    cfg: OAuthConfig,
    http: reqwest::Client,
    endpoints: Endpoints,
    redirect_uri: String,
    verifier: String,
    state: String,
}

async fn run_flow(
    listener: TcpListener,
    ctx: FlowCtx,
    mut cancel_rx: watch::Receiver<bool>,
    timeout: Duration,
) -> AppResult<SignInOutcome> {
    let callback = tokio::select! {
        biased;
        // Err(_) here means every sender is gone (flow + handles dropped): also a cancellation.
        _ = cancel_rx.wait_for(|c| *c) => Err(AppError::Cancelled),
        _ = tokio::time::sleep(timeout) => Err(AppError::Timeout),
        r = serve(listener, &ctx) => r,
    };
    // The listener (moved into `serve`) is dropped by now, so the port is closed.
    let result = match callback {
        // From here on, cancel/timeout must not drop the exchange half-way: see `finish_sign_in`.
        Ok((code, stream)) => finish_sign_in(&ctx, &code, stream, &cancel_rx).await,
        Err(e) => Err(e),
    };
    match &result {
        Ok(o) => log::info!("OAuth: sign-in completed for {}", o.email),
        Err(e) => log::info!("OAuth: sign-in ended: {}", e.kind()),
    }
    result
}

struct HttpRequest {
    method: String,
    target: String,
}

/// Accepts loopback connections until a callback with the right `state` arrives. Returns the
/// authorization code plus the browser's connection (answered once the sign-in is decided).
async fn serve(listener: TcpListener, ctx: &FlowCtx) -> AppResult<(String, TcpStream)> {
    let (req_tx, mut req_rx) = mpsc::channel::<(HttpRequest, TcpStream)>(16);
    // Owned here so that ending the flow aborts any half-read connections.
    let mut readers = JoinSet::new();
    // Oldest first; used to keep at most MAX_LOOPBACK_READERS connections open while reading.
    let mut live: VecDeque<AbortHandle> = VecDeque::new();
    loop {
        tokio::select! {
            accepted = listener.accept() => match accepted {
                Ok((stream, _)) => {
                    live.retain(|h| !h.is_finished());
                    if live.len() >= MAX_LOOPBACK_READERS {
                        if let Some(oldest) = live.pop_front() {
                            // Aborting drops the task's TcpStream, closing that connection.
                            oldest.abort();
                        }
                    }
                    let tx = req_tx.clone();
                    live.push_back(readers.spawn(async move {
                        let mut stream = stream;
                        if let Some(req) = read_request(&mut stream).await {
                            let _ = tx.send((req, stream)).await;
                        }
                    }));
                }
                Err(e) => {
                    log::warn!("OAuth: loopback accept failed: {e}");
                    tokio::time::sleep(Duration::from_millis(100)).await;
                }
            },
            Some((req, stream)) = req_rx.recv() => {
                if let Some(result) = handle_request(req, stream, ctx).await {
                    return result;
                }
            }
            Some(_) = readers.join_next() => {}
        }
    }
}

/// Reads the request head (bounded in size and time) and parses the request line.
async fn read_request(stream: &mut TcpStream) -> Option<HttpRequest> {
    let head = tokio::time::timeout(REQUEST_READ_TIMEOUT, async {
        let mut buf = Vec::with_capacity(1024);
        let mut chunk = [0u8; 2048];
        loop {
            let n = stream.read(&mut chunk).await.ok()?;
            if n == 0 {
                return if buf.is_empty() { None } else { Some(buf) };
            }
            buf.extend_from_slice(&chunk[..n]);
            if buf.windows(4).any(|w| w == b"\r\n\r\n") || buf.len() >= MAX_REQUEST_HEAD {
                return Some(buf);
            }
        }
    })
    .await
    .ok()??;

    let parsed = parse_request_line(&head);
    if parsed.is_none() {
        respond(
            stream,
            400,
            "Bad Request",
            &page(
                PageKind::Error,
                "Bad request",
                "Calenvyx couldn't read this request.",
            ),
        )
        .await;
    }
    parsed
}

fn parse_request_line(head: &[u8]) -> Option<HttpRequest> {
    let end = head
        .windows(2)
        .position(|w| w == b"\r\n")
        .unwrap_or(head.len());
    let line = std::str::from_utf8(&head[..end]).ok()?;
    let mut parts = line.split(' ');
    let method = parts.next()?.to_owned();
    let target = parts.next()?.to_owned();
    let version = parts.next()?;
    if method.is_empty()
        || !target.starts_with('/')
        || !version.starts_with("HTTP/1.")
        || parts.next().is_some()
    {
        return None;
    }
    Some(HttpRequest { method, target })
}

/// Returns Some(Ok((code, stream))) for the genuine callback, Some(Err(_)) when the flow is decided
/// without a code (denied / Google error), None to keep waiting.
async fn handle_request(
    req: HttpRequest,
    mut stream: TcpStream,
    ctx: &FlowCtx,
) -> Option<AppResult<(String, TcpStream)>> {
    let (path, query) = req
        .target
        .split_once('?')
        .unwrap_or((req.target.as_str(), ""));
    if req.method != "GET" || path != "/" {
        log::debug!(
            "OAuth: ignoring loopback request {} {}",
            req.method,
            sanitize_path(path)
        );
        respond(
            &mut stream,
            404,
            "Not Found",
            &page(
                PageKind::Error,
                "Not found",
                "This page isn't part of Calenvyx sign-in.",
            ),
        )
        .await;
        return None;
    }

    let mut params: HashMap<String, String> = HashMap::new();
    for (k, v) in url::form_urlencoded::parse(query.as_bytes()) {
        params
            .entry(k.into_owned())
            .or_insert_with(|| v.into_owned());
    }

    let state_ok = params.get("state").is_some_and(|s| ct_eq(s, &ctx.state));
    if !state_ok {
        log::warn!("OAuth: ignoring a loopback callback with a missing or mismatched state");
        respond(
            &mut stream,
            400,
            "Bad Request",
            &page(
                PageKind::Error,
                "This sign-in link doesn't match",
                "It may be from an earlier attempt. Return to Calenvyx and click “Connect Google account” again.",
            ),
        )
        .await;
        return None;
    }

    if let Some(error) = params.get("error") {
        if error == "access_denied" {
            respond(
                &mut stream,
                200,
                "OK",
                &page(
                    PageKind::Cancelled,
                    "Sign-in cancelled",
                    "No changes were made. You can close this tab and return to Calenvyx.",
                ),
            )
            .await;
            return Some(Err(AppError::Cancelled));
        }
        let detail = params
            .get("error_description")
            .map(String::as_str)
            .unwrap_or(error.as_str());
        let msg = format!("Google returned an error: {detail}");
        respond(
            &mut stream,
            200,
            "OK",
            &page(PageKind::Error, "Couldn't connect your account", &msg),
        )
        .await;
        return Some(Err(AppError::OAuth(msg)));
    }

    let Some(code) = params.get("code").filter(|c| !c.is_empty()) else {
        let msg = "Google didn't return an authorization code.";
        respond(
            &mut stream,
            400,
            "Bad Request",
            &page(PageKind::Error, "Couldn't connect your account", msg),
        )
        .await;
        return Some(Err(AppError::OAuth(msg.into())));
    };
    Some(Ok((code.clone(), stream)))
}

/// Exchanges the code and answers the browser. Not preempted by cancel/timeout (Google may already have
/// issued tokens); a cancellation that arrived meanwhile revokes the new grant and yields Cancelled.
async fn finish_sign_in(
    ctx: &FlowCtx,
    code: &str,
    mut stream: TcpStream,
    cancel_rx: &watch::Receiver<bool>,
) -> AppResult<SignInOutcome> {
    log::info!("OAuth: received the authorization callback; exchanging the code");
    let result = complete_sign_in(ctx, code).await;
    // A dropped sender (flow + every handle gone) means nobody can receive the result: also a cancellation.
    let cancelled = *cancel_rx.borrow() || cancel_rx.has_changed().is_err();
    if cancelled {
        if let Ok(o) = &result {
            log::info!(
                "OAuth: sign-in was cancelled during the code exchange; revoking the new grant"
            );
            revoke_token_at(&ctx.endpoints.revoke, &ctx.http, &o.refresh_token).await;
        }
        respond(
            &mut stream,
            200,
            "OK",
            &page(
                PageKind::Cancelled,
                "Sign-in cancelled",
                "Calenvyx didn't keep access to this account. You can close this tab.",
            ),
        )
        .await;
        return Err(AppError::Cancelled);
    }
    match &result {
        Ok(o) => {
            // Not "connected" yet: Calenvyx still has to save the account, which can fail.
            let body = format!(
                "Return to Calenvyx to finish connecting {}. You can close this tab.",
                o.email
            );
            respond(
                &mut stream,
                200,
                "OK",
                &page(PageKind::Success, "Almost done", &body),
            )
            .await;
        }
        Err(e) => {
            respond(
                &mut stream,
                200,
                "OK",
                &page(
                    PageKind::Error,
                    "Couldn't connect your account",
                    &user_message(e),
                ),
            )
            .await;
        }
    }
    result
}

/// Path only, bounded, for debug logs (query strings may carry codes).
fn sanitize_path(path: &str) -> String {
    path.chars()
        .take(64)
        .filter(|c| c.is_ascii_graphic())
        .collect()
}

fn user_message(e: &AppError) -> String {
    match e {
        AppError::OAuth(m) => m.clone(),
        AppError::Network(_) => {
            "Calenvyx couldn't reach Google. Check your internet connection and try again.".into()
        }
        other => other.to_string(),
    }
}

async fn respond(stream: &mut TcpStream, status: u16, reason: &str, html: &str) {
    let response = format!(
        "HTTP/1.1 {status} {reason}\r\n\
         Content-Type: text/html; charset=utf-8\r\n\
         Content-Length: {}\r\n\
         Cache-Control: no-store\r\n\
         Referrer-Policy: no-referrer\r\n\
         X-Content-Type-Options: nosniff\r\n\
         Content-Security-Policy: default-src 'none'; style-src 'unsafe-inline'; img-src data:\r\n\
         Connection: close\r\n\r\n{html}",
        html.len()
    );
    let write = async {
        stream.write_all(response.as_bytes()).await?;
        stream.flush().await?;
        stream.shutdown().await
    };
    if let Err(e) = tokio::time::timeout(RESPONSE_WRITE_TIMEOUT, write)
        .await
        .unwrap_or_else(|_| {
            Err(std::io::Error::new(
                std::io::ErrorKind::TimedOut,
                "write timed out",
            ))
        })
    {
        log::debug!("OAuth: couldn't answer the browser: {e}");
    }
}

// ───────────────────────────── browser pages ─────────────────────────────

#[derive(Clone, Copy, PartialEq, Eq)]
enum PageKind {
    Success,
    Cancelled,
    Error,
}

fn html_escape(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    for c in s.chars() {
        match c {
            '&' => out.push_str("&amp;"),
            '<' => out.push_str("&lt;"),
            '>' => out.push_str("&gt;"),
            '"' => out.push_str("&quot;"),
            '\'' => out.push_str("&#39;"),
            _ => out.push(c),
        }
    }
    out
}

/// Self-contained branded page (inline CSS + SVG, no external requests).
fn page(kind: PageKind, title: &str, message: &str) -> String {
    let (badge_class, badge_svg) = match kind {
        PageKind::Success => (
            "ok",
            r#"<svg viewBox="0 0 24 24" width="26" height="26" aria-hidden="true"><path d="M5 12.5l4.5 4.5L19 7.5" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"/></svg>"#,
        ),
        PageKind::Cancelled => (
            "muted",
            r#"<svg viewBox="0 0 24 24" width="24" height="24" aria-hidden="true"><path d="M7 7l10 10M17 7L7 17" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"/></svg>"#,
        ),
        PageKind::Error => (
            "err",
            r#"<svg viewBox="0 0 24 24" width="24" height="24" aria-hidden="true"><path d="M12 7v6.5" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round"/><circle cx="12" cy="17.2" r="1.5" fill="currentColor"/></svg>"#,
        ),
    };
    let title = html_escape(title);
    let message = html_escape(message);
    format!(
        r#"<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="referrer" content="no-referrer">
<title>{title} · Calenvyx</title>
<style>
  :root {{
    --accent: #0B8F6A; --accent-tint: #E4EFEA; --bg: #F3F4F1; --card: #FFFFFF;
    --text: #1C211E; --body: #5C6259; --muted: #8A8F87; --border: #E2E4DF;
    --err: #E5484D; --err-tint: #FCE8E9; --neutral-tint: #EEF0EC;
  }}
  @media (prefers-color-scheme: dark) {{
    :root {{
      --accent: #2BB38C; --accent-tint: #173A2F; --bg: #121513; --card: #1B1F1C;
      --text: #ECEFEA; --body: #B3B8AF; --muted: #8A8F87; --border: #2B302C;
      --err: #FF6B70; --err-tint: #3A1D1F; --neutral-tint: #262B27;
    }}
  }}
  * {{ box-sizing: border-box; }}
  html, body {{ height: 100%; margin: 0; }}
  body {{
    display: flex; align-items: center; justify-content: center; padding: 24px;
    background: var(--bg); color: var(--text);
    font-family: "Inter", "Inter Variable", -apple-system, BlinkMacSystemFont, "SF Pro Text", "Helvetica Neue", Arial, sans-serif;
    -webkit-font-smoothing: antialiased;
  }}
  .card {{
    width: 100%; max-width: 420px; padding: 36px 32px 28px; text-align: center;
    background: var(--card); border: 1px solid var(--border); border-radius: 14px;
    box-shadow: 0 1px 3px rgba(0,0,0,.06), 0 12px 32px rgba(0,0,0,.08);
  }}
  .brand {{ display: inline-flex; align-items: center; gap: 8px; margin-bottom: 28px;
    font-size: 13px; font-weight: 700; letter-spacing: -0.1px; color: var(--text); }}
  .logo {{ width: 22px; height: 22px; border-radius: 6px; background: var(--accent);
    display: inline-flex; align-items: center; justify-content: center; color: #fff; }}
  .badge {{ width: 56px; height: 56px; border-radius: 50%; margin: 0 auto 18px;
    display: flex; align-items: center; justify-content: center; }}
  .badge.ok {{ background: var(--accent-tint); color: var(--accent); }}
  .badge.err {{ background: var(--err-tint); color: var(--err); }}
  .badge.muted {{ background: var(--neutral-tint); color: var(--muted); }}
  h1 {{ margin: 0 0 8px; font-size: 20px; font-weight: 700; letter-spacing: -0.3px; }}
  p {{ margin: 0; font-size: 13.5px; line-height: 1.55; font-weight: 500; color: var(--body); }}
  .foot {{ margin-top: 26px; padding-top: 16px; border-top: 1px solid var(--border);
    font-size: 11.5px; color: var(--muted); }}
</style>
</head>
<body>
  <main class="card" role="main">
    <div class="brand">
      <span class="logo"><svg viewBox="0 0 24 24" width="14" height="14" aria-hidden="true"><rect x="4" y="5.5" width="16" height="14" rx="3" fill="none" stroke="currentColor" stroke-width="2"/><path d="M4 10h16M8.5 3.5v4M15.5 3.5v4" stroke="currentColor" stroke-width="2" stroke-linecap="round"/></svg></span>
      Calenvyx
    </div>
    <div class="badge {badge_class}">{badge_svg}</div>
    <h1>{title}</h1>
    <p>{message}</p>
    <div class="foot">Calenvyx connects through Google and never sees your password.</div>
  </main>
</body>
</html>
"#
    )
}

// ───────────────────────────── token endpoint ─────────────────────────────

#[derive(Deserialize)]
struct TokenResponse {
    access_token: String,
    #[serde(default)]
    expires_in: Option<i64>,
    #[serde(default)]
    refresh_token: Option<String>,
    #[serde(default)]
    scope: Option<String>,
}

#[derive(Deserialize, Default)]
struct OAuthErrorBody {
    #[serde(default)]
    error: String,
    #[serde(default)]
    error_description: Option<String>,
}

#[derive(Deserialize)]
struct UserInfo {
    sub: String,
    #[serde(default)]
    email: Option<String>,
    #[serde(default)]
    name: Option<String>,
    #[serde(default)]
    picture: Option<String>,
    #[serde(default)]
    hd: Option<String>,
}

/// reqwest errors without the URL (keeps log lines/messages short; our URLs carry no secrets anyway).
fn net_err(e: reqwest::Error) -> AppError {
    AppError::Network(e.without_url().to_string())
}

fn expires_at(expires_in: Option<i64>) -> DateTime<Utc> {
    let secs = expires_in
        .filter(|s| *s > 0)
        .unwrap_or(DEFAULT_EXPIRES_IN_SECS);
    Utc::now() + chrono::Duration::seconds(secs)
}

fn non_empty(v: Option<String>) -> Option<String> {
    v.map(|s| s.trim().to_owned()).filter(|s| !s.is_empty())
}

async fn complete_sign_in(ctx: &FlowCtx, code: &str) -> AppResult<SignInOutcome> {
    let resp = ctx
        .http
        .post(&ctx.endpoints.token)
        .timeout(HTTP_TIMEOUT)
        .header(reqwest::header::ACCEPT, "application/json")
        .form(&[
            ("code", code),
            ("client_id", ctx.cfg.client_id.as_str()),
            ("client_secret", ctx.cfg.client_secret.as_str()),
            ("code_verifier", ctx.verifier.as_str()),
            ("grant_type", "authorization_code"),
            ("redirect_uri", ctx.redirect_uri.as_str()),
        ])
        .send()
        .await
        .map_err(net_err)?;
    let status = resp.status();
    let bytes = resp.bytes().await.map_err(net_err)?;
    if !status.is_success() {
        let err: OAuthErrorBody = serde_json::from_slice(&bytes).unwrap_or_default();
        log::warn!(
            "OAuth: code exchange failed (HTTP {}, error={:?})",
            status.as_u16(),
            err.error
        );
        return Err(exchange_error(status, &err));
    }
    let tokens: TokenResponse = serde_json::from_slice(&bytes).map_err(|_| {
        AppError::OAuth("Google sent an unexpected response while signing in.".into())
    })?;

    let granted_scopes: Vec<String> = tokens
        .scope
        .as_deref()
        .unwrap_or("")
        .split_whitespace()
        .map(str::to_owned)
        .collect();
    if !granted_scopes.iter().any(|s| s == CALENDAR_SCOPE) {
        // Scope names aren't secret; they make "why wasn't calendar granted?" diagnosable.
        log::warn!(
            "OAuth: the calendar scope was not granted (granted: {:?}); revoking the partial grant",
            granted_scopes
        );
        let to_revoke = tokens
            .refresh_token
            .as_deref()
            .unwrap_or(&tokens.access_token);
        revoke_token_at(&ctx.endpoints.revoke, &ctx.http, to_revoke).await;
        return Err(AppError::OAuth(CALENDAR_NOT_GRANTED.into()));
    }
    let Some(refresh_token) = non_empty(tokens.refresh_token) else {
        return Err(AppError::OAuth(
            "Google didn't provide offline access for this account. Please try connecting again."
                .into(),
        ));
    };
    let access_expires_at = expires_at(tokens.expires_in);

    let userinfo = fetch_userinfo(&ctx.http, &ctx.endpoints.userinfo, &tokens.access_token).await;
    let profile = match userinfo {
        Ok(p) => p,
        Err(e) => {
            // The grant already exists at Google but nobody will store its refresh token: revoke it.
            log::warn!(
                "OAuth: couldn't read the profile after the code exchange; revoking the new grant"
            );
            revoke_token_at(&ctx.endpoints.revoke, &ctx.http, &refresh_token).await;
            return Err(e);
        }
    };
    Ok(SignInOutcome {
        access_token: tokens.access_token,
        access_expires_at,
        refresh_token,
        granted_scopes,
        google_sub: profile.sub,
        email: profile.email.unwrap_or_default(),
        name: non_empty(profile.name),
        picture_url: non_empty(profile.picture),
        hosted_domain: non_empty(profile.hd),
    })
}

fn exchange_error(status: reqwest::StatusCode, err: &OAuthErrorBody) -> AppError {
    match err.error.as_str() {
        "invalid_client" | "unauthorized_client" => AppError::OAuth(
            "Google rejected Calenvyx's OAuth client. Check GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET in .env (it must be a “Desktop app” client).".into(),
        ),
        "invalid_grant" => AppError::OAuth("The sign-in code expired or was already used. Please try again.".into()),
        _ if status.is_server_error() => {
            AppError::Network(format!("Google's sign-in service is unavailable right now (HTTP {}).", status.as_u16()))
        }
        "" => AppError::OAuth(format!("Google returned HTTP {} while signing in.", status.as_u16())),
        code => {
            let detail = err.error_description.as_deref().unwrap_or(code);
            AppError::OAuth(format!("Google rejected the sign-in ({detail})."))
        }
    }
}

async fn fetch_userinfo(
    http: &reqwest::Client,
    url: &str,
    access_token: &str,
) -> AppResult<UserInfo> {
    let resp = http
        .get(url)
        .timeout(HTTP_TIMEOUT)
        .bearer_auth(access_token)
        .header(reqwest::header::ACCEPT, "application/json")
        .send()
        .await
        .map_err(net_err)?;
    let status = resp.status();
    if !status.is_success() {
        log::warn!("OAuth: userinfo request failed (HTTP {})", status.as_u16());
        return Err(if status.is_server_error() {
            AppError::Network(format!(
                "Google's profile service is unavailable right now (HTTP {}).",
                status.as_u16()
            ))
        } else {
            AppError::OAuth(format!(
                "Couldn't read your Google profile (HTTP {}).",
                status.as_u16()
            ))
        });
    }
    let info: UserInfo = resp
        .json()
        .await
        .map_err(|_| AppError::OAuth("Google sent an unexpected profile response.".into()))?;
    if info.sub.trim().is_empty() {
        return Err(AppError::OAuth(
            "Google didn't return an account id.".into(),
        ));
    }
    if non_empty(info.email.clone()).is_none() {
        return Err(AppError::OAuth(
            "Google didn't share this account's email address.".into(),
        ));
    }
    Ok(info)
}

pub(crate) async fn refresh_access_token_at(
    token_url: &str,
    cfg: &OAuthConfig,
    http: &reqwest::Client,
    account_id: &str,
    refresh_token: &str,
) -> AppResult<RefreshedToken> {
    let resp = http
        .post(token_url)
        .timeout(HTTP_TIMEOUT)
        .header(reqwest::header::ACCEPT, "application/json")
        .form(&[
            ("client_id", cfg.client_id.as_str()),
            ("client_secret", cfg.client_secret.as_str()),
            ("grant_type", "refresh_token"),
            ("refresh_token", refresh_token),
        ])
        .send()
        .await
        .map_err(net_err)?;
    let status = resp.status();
    let bytes = resp.bytes().await.map_err(net_err)?;
    if !status.is_success() {
        let err: OAuthErrorBody = serde_json::from_slice(&bytes).unwrap_or_default();
        log::warn!(
            "OAuth: token refresh failed for account {account_id} (HTTP {}, error={:?})",
            status.as_u16(),
            err.error
        );
        return Err(match err.error.as_str() {
            // unauthorized_client: the refresh token was issued to another OAuth client (e.g. the client in
            // .env changed). Retrying can never work, but reconnecting mints a token for the current client.
            "invalid_grant" | "unauthorized_client" => AppError::ReauthRequired(account_id.to_owned()),
            _ if status.is_server_error() || status.as_u16() == 429 => AppError::Network(format!(
                "Google's sign-in service is unavailable right now (HTTP {}).",
                status.as_u16()
            )),
            // The configured client itself is broken: reconnecting won't help.
            "invalid_client" => AppError::OAuth(
                "Google rejected Calenvyx's OAuth client. Check GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET in .env.".into(),
            ),
            "" => AppError::OAuth(format!("Couldn't refresh Google access (HTTP {}).", status.as_u16())),
            code => AppError::OAuth(format!(
                "Couldn't refresh Google access ({}).",
                err.error_description.as_deref().unwrap_or(code)
            )),
        });
    }
    let tokens: TokenResponse = serde_json::from_slice(&bytes).map_err(|_| {
        AppError::OAuth("Google sent an unexpected response while refreshing access.".into())
    })?;
    if tokens.access_token.is_empty() {
        return Err(AppError::OAuth(
            "Google returned an empty access token.".into(),
        ));
    }
    Ok(RefreshedToken {
        access_token: tokens.access_token,
        expires_at: expires_at(tokens.expires_in),
    })
}

pub(crate) async fn revoke_token_at(revoke_url: &str, http: &reqwest::Client, token: &str) {
    let res = http
        .post(revoke_url)
        .timeout(REVOKE_TIMEOUT)
        .form(&[("token", token)])
        .send()
        .await;
    match res {
        Ok(r) if r.status().is_success() => log::info!("OAuth: token revoked at Google"),
        // 400 invalid_token = already revoked/expired: nothing left to do.
        Ok(r) => log::info!(
            "OAuth: token revocation returned HTTP {}",
            r.status().as_u16()
        ),
        Err(e) => log::warn!("OAuth: token revocation failed: {}", e.without_url()),
    }
}

// ───────────────────────────── test support ─────────────────────────────

/// A tiny fake of Google's token/userinfo/revoke endpoints for in-crate tests.
#[cfg(test)]
pub(crate) mod fake_google {
    use super::Endpoints;
    use std::sync::{Arc, Mutex};
    use std::time::Duration;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::TcpListener;

    #[derive(Debug, Clone)]
    pub struct Recorded {
        pub method: String,
        pub path: String,
        pub authorization: Option<String>,
        pub form: Vec<(String, String)>,
    }

    impl Recorded {
        pub fn param(&self, k: &str) -> Option<&str> {
            self.form
                .iter()
                .find(|(key, _)| key == k)
                .map(|(_, v)| v.as_str())
        }
    }

    #[derive(Clone)]
    pub struct Behavior {
        /// (status, json) for grant_type=authorization_code
        pub exchange: (u16, String),
        /// (status, json) for grant_type=refresh_token
        pub refresh: (u16, String),
        pub userinfo: (u16, String),
        pub delay: Duration,
    }

    impl Default for Behavior {
        fn default() -> Self {
            Behavior {
                exchange: (
                    200,
                    r#"{"access_token":"ya29.access","expires_in":3599,"refresh_token":"1//refresh","scope":"openid https://www.googleapis.com/auth/userinfo.email https://www.googleapis.com/auth/calendar https://www.googleapis.com/auth/userinfo.profile","token_type":"Bearer","id_token":"x.y.z"}"#.into(),
                ),
                refresh: (200, r#"{"access_token":"ya29.refreshed","expires_in":3599,"token_type":"Bearer"}"#.into()),
                userinfo: (
                    200,
                    r#"{"sub":"1234567890","email":"sam@northwind.co","email_verified":true,"name":"Sam Rivera","picture":"https://lh3.googleusercontent.com/a/x","hd":"northwind.co"}"#.into(),
                ),
                delay: Duration::ZERO,
            }
        }
    }

    pub struct FakeGoogle {
        pub endpoints: Endpoints,
        pub log: Arc<Mutex<Vec<Recorded>>>,
        pub behavior: Arc<Mutex<Behavior>>,
    }

    impl FakeGoogle {
        pub fn requests(&self, path: &str) -> Vec<Recorded> {
            self.log
                .lock()
                .unwrap()
                .iter()
                .filter(|r| r.path == path)
                .cloned()
                .collect()
        }
    }

    pub async fn start(behavior: Behavior) -> FakeGoogle {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let base = format!("http://{}", listener.local_addr().unwrap());
        let log = Arc::new(Mutex::new(Vec::new()));
        let behavior = Arc::new(Mutex::new(behavior));
        let (log2, beh2) = (log.clone(), behavior.clone());
        tokio::spawn(async move {
            loop {
                let Ok((mut s, _)) = listener.accept().await else {
                    return;
                };
                let (log, beh) = (log2.clone(), beh2.clone());
                tokio::spawn(async move {
                    let mut buf = Vec::new();
                    let mut chunk = [0u8; 4096];
                    let (head_end, content_len) = loop {
                        let n = s.read(&mut chunk).await.unwrap_or(0);
                        if n == 0 {
                            return;
                        }
                        buf.extend_from_slice(&chunk[..n]);
                        if let Some(p) = buf.windows(4).position(|w| w == b"\r\n\r\n") {
                            let head = String::from_utf8_lossy(&buf[..p]).to_string();
                            let len = head
                                .lines()
                                .find_map(|l| {
                                    let (k, v) = l.split_once(':')?;
                                    k.eq_ignore_ascii_case("content-length")
                                        .then(|| v.trim().parse::<usize>().ok())?
                                })
                                .unwrap_or(0);
                            break (p + 4, len);
                        }
                    };
                    while buf.len() < head_end + content_len {
                        let n = s.read(&mut chunk).await.unwrap_or(0);
                        if n == 0 {
                            break;
                        }
                        buf.extend_from_slice(&chunk[..n]);
                    }
                    let head = String::from_utf8_lossy(&buf[..head_end]).to_string();
                    let body = &buf[head_end..];
                    let mut line = head.lines().next().unwrap_or("").split(' ');
                    let method = line.next().unwrap_or("").to_string();
                    let path = line
                        .next()
                        .unwrap_or("")
                        .split('?')
                        .next()
                        .unwrap_or("")
                        .to_string();
                    let authorization = head.lines().find_map(|l| {
                        let (k, v) = l.split_once(':')?;
                        k.eq_ignore_ascii_case("authorization")
                            .then(|| v.trim().to_string())
                    });
                    let form: Vec<(String, String)> = url::form_urlencoded::parse(body)
                        .map(|(k, v)| (k.into_owned(), v.into_owned()))
                        .collect();
                    let rec = Recorded {
                        method,
                        path: path.clone(),
                        authorization,
                        form,
                    };
                    let b = beh.lock().unwrap().clone();
                    let (status, json) = match path.as_str() {
                        "/token" if rec.param("grant_type") == Some("refresh_token") => {
                            b.refresh.clone()
                        }
                        "/token" => b.exchange.clone(),
                        "/userinfo" => b.userinfo.clone(),
                        "/revoke" => (200, "{}".to_string()),
                        _ => (404, r#"{"error":"not_found"}"#.to_string()),
                    };
                    log.lock().unwrap().push(rec);
                    if !b.delay.is_zero() {
                        tokio::time::sleep(b.delay).await;
                    }
                    let resp = format!(
                        "HTTP/1.1 {status} X\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{json}",
                        json.len()
                    );
                    let _ = s.write_all(resp.as_bytes()).await;
                    let _ = s.shutdown().await;
                });
            }
        });
        FakeGoogle {
            endpoints: Endpoints {
                auth: format!("{base}/auth"),
                token: format!("{base}/token"),
                userinfo: format!("{base}/userinfo"),
                revoke: format!("{base}/revoke"),
            },
            log,
            behavior,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::fake_google::{self, Behavior};
    use super::*;

    fn cfg() -> OAuthConfig {
        OAuthConfig {
            client_id: "cid.apps.googleusercontent.com".into(),
            client_secret: "csecret".into(),
        }
    }

    fn client() -> reqwest::Client {
        reqwest::Client::builder().no_proxy().build().unwrap()
    }

    fn query(url: &str) -> HashMap<String, String> {
        url::Url::parse(url)
            .unwrap()
            .query_pairs()
            .into_owned()
            .collect()
    }

    #[test]
    fn pkce_rfc7636_appendix_b() {
        assert_eq!(
            pkce_challenge("dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk"),
            "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM"
        );
    }

    #[test]
    fn verifier_and_state_shape() {
        let v = pkce_verifier();
        assert_eq!(v.len(), 64);
        assert!(v.bytes().all(|b| UNRESERVED.contains(&b)));
        assert_ne!(v, pkce_verifier());
        let s = random_state();
        assert_eq!(URL_SAFE_NO_PAD.decode(&s).unwrap().len(), 32);
        assert!(ct_eq(&s, &s.clone()));
        assert!(!ct_eq(&s, &random_state()));
        assert!(!ct_eq("abc", "abcd"));
    }

    #[test]
    fn auth_url_has_all_params() {
        let url = build_auth_url(
            &Endpoints::default().auth,
            "cid",
            "http://127.0.0.1:5555",
            "chal",
            "st",
        )
        .unwrap();
        assert!(url.starts_with("https://accounts.google.com/o/oauth2/v2/auth?"));
        let q = query(&url);
        assert_eq!(q["response_type"], "code");
        assert_eq!(q["client_id"], "cid");
        assert_eq!(q["redirect_uri"], "http://127.0.0.1:5555");
        assert_eq!(
            q["scope"],
            "openid email profile https://www.googleapis.com/auth/calendar"
        );
        assert_eq!(q["code_challenge"], "chal");
        assert_eq!(q["code_challenge_method"], "S256");
        assert_eq!(q["state"], "st");
        assert_eq!(q["access_type"], "offline");
        assert_eq!(q["prompt"], "consent");
        assert_eq!(q["include_granted_scopes"], "true");
    }

    #[test]
    fn request_line_parsing() {
        let r =
            parse_request_line(b"GET /?code=a%2Fb&state=x HTTP/1.1\r\nHost: x\r\n\r\n").unwrap();
        assert_eq!(r.method, "GET");
        assert_eq!(r.target, "/?code=a%2Fb&state=x");
        assert!(parse_request_line(b"garbage\r\n\r\n").is_none());
        assert!(parse_request_line(b"GET http://evil/ HTTP/1.1\r\n\r\n").is_none());
    }

    #[test]
    fn pages_escape_and_brand() {
        let html = page(PageKind::Error, "<b>", "a & \"b\"");
        assert!(html.contains("&lt;b&gt;"));
        assert!(html.contains("a &amp; &quot;b&quot;"));
        assert!(html.contains("#0B8F6A"));
        assert!(!html.contains("<b>"));
    }

    #[tokio::test]
    async fn full_loopback_flow_against_fake_google() {
        let fake = fake_google::start(Behavior::default()).await;
        let http = client();
        let flow = SignInFlow::begin_with(
            cfg(),
            http.clone(),
            fake.endpoints.clone(),
            Duration::from_secs(30),
        )
        .await
        .unwrap();
        let q = query(&flow.auth_url);
        assert!(flow.auth_url.starts_with(&fake.endpoints.auth));
        let redirect = q["redirect_uri"].clone();
        assert_eq!(redirect, format!("http://127.0.0.1:{}", flow.port()));
        let state = q["state"].clone();

        // Unrelated path → 404, flow keeps going.
        let r = http
            .get(format!("{redirect}/favicon.ico"))
            .send()
            .await
            .unwrap();
        assert_eq!(r.status().as_u16(), 404);
        assert_eq!(r.headers()["connection"], "close");
        // Wrong state → error page, flow keeps going.
        let r = http
            .get(format!("{redirect}/?state=nope&code=evil"))
            .send()
            .await
            .unwrap();
        assert_eq!(r.status().as_u16(), 400);
        assert!(r.text().await.unwrap().contains("doesn"));
        // An idle preconnect must not block the real callback.
        let _idle = TcpStream::connect(("127.0.0.1", flow.port()))
            .await
            .unwrap();

        // The genuine redirect (percent-encoded code like Google's "4/0Ab...").
        let cb = format!(
            "{redirect}/?state={}&code=4%2F0AbCD-ef&scope=email%20openid%20https%3A%2F%2Fwww.googleapis.com%2Fauth%2Fcalendar",
            state
        );
        let r = http.get(cb).send().await.unwrap();
        assert_eq!(r.status().as_u16(), 200);
        let body = r.text().await.unwrap();
        assert!(body.contains("Almost done"), "{body}");
        assert!(
            body.contains("Return to Calenvyx to finish connecting sam@northwind.co"),
            "{body}"
        );
        assert!(!body.contains("connected —"));

        // wait() after the callback already arrived.
        let out = flow.wait().await.unwrap();
        assert_eq!(out.access_token, "ya29.access");
        assert_eq!(out.refresh_token, "1//refresh");
        assert_eq!(out.google_sub, "1234567890");
        assert_eq!(out.email, "sam@northwind.co");
        assert_eq!(out.name.as_deref(), Some("Sam Rivera"));
        assert_eq!(out.hosted_domain.as_deref(), Some("northwind.co"));
        assert!(out.picture_url.is_some());
        assert!(out.granted_scopes.iter().any(|s| s == CALENDAR_SCOPE));
        let left = out.access_expires_at - Utc::now();
        assert!(left > chrono::Duration::seconds(3500) && left <= chrono::Duration::seconds(3600));

        let tok = fake.requests("/token");
        assert_eq!(tok.len(), 1);
        let t = &tok[0];
        assert_eq!(t.method, "POST");
        assert_eq!(t.param("grant_type"), Some("authorization_code"));
        assert_eq!(t.param("code"), Some("4/0AbCD-ef"));
        assert_eq!(t.param("client_id"), Some("cid.apps.googleusercontent.com"));
        assert_eq!(t.param("client_secret"), Some("csecret"));
        assert_eq!(t.param("redirect_uri"), Some(redirect.as_str()));
        let verifier = t.param("code_verifier").unwrap();
        assert_eq!(pkce_challenge(verifier), q["code_challenge"]);
        let ui = fake.requests("/userinfo");
        assert_eq!(ui.len(), 1);
        assert_eq!(ui[0].authorization.as_deref(), Some("Bearer ya29.access"));
        assert!(fake.requests("/revoke").is_empty());

        // Listener is closed once the flow is done.
        tokio::time::sleep(Duration::from_millis(50)).await;
        assert!(TcpStream::connect(("127.0.0.1", flow_port(&redirect)))
            .await
            .is_err());
    }

    fn flow_port(redirect: &str) -> u16 {
        url::Url::parse(redirect).unwrap().port().unwrap()
    }

    async fn start_flow(
        fake: &fake_google::FakeGoogle,
        timeout: Duration,
    ) -> (SignInFlow, String, String) {
        let flow = SignInFlow::begin_with(cfg(), client(), fake.endpoints.clone(), timeout)
            .await
            .unwrap();
        let q = query(&flow.auth_url);
        (flow, q["redirect_uri"].clone(), q["state"].clone())
    }

    #[tokio::test]
    async fn access_denied_is_cancelled() {
        let fake = fake_google::start(Behavior::default()).await;
        let (flow, redirect, state) = start_flow(&fake, Duration::from_secs(30)).await;
        let waiter = tokio::spawn(flow.wait());
        let r = client()
            .get(format!("{redirect}/?error=access_denied&state={state}"))
            .send()
            .await
            .unwrap();
        assert!(r.text().await.unwrap().contains("Sign-in cancelled"));
        assert!(matches!(waiter.await.unwrap(), Err(AppError::Cancelled)));
        assert!(fake.requests("/token").is_empty());
    }

    #[tokio::test]
    async fn calendar_scope_unticked_is_rejected_and_revoked() {
        let b = Behavior { exchange: (200, r#"{"access_token":"ya29.a","expires_in":3599,"refresh_token":"1//partial","scope":"openid https://www.googleapis.com/auth/userinfo.email"}"#.into()), ..Behavior::default() };
        let fake = fake_google::start(b).await;
        let (flow, redirect, state) = start_flow(&fake, Duration::from_secs(30)).await;
        let r = client()
            .get(format!("{redirect}/?state={state}&code=c"))
            .send()
            .await
            .unwrap();
        assert!(r.text().await.unwrap().contains("Calendar access wasn"));
        match flow.wait().await {
            Err(AppError::OAuth(m)) => assert_eq!(m, CALENDAR_NOT_GRANTED),
            other => panic!("unexpected {other:?}"),
        }
        let rv = fake.requests("/revoke");
        assert_eq!(rv.len(), 1);
        assert_eq!(rv[0].param("token"), Some("1//partial"));
        assert!(fake.requests("/userinfo").is_empty());
    }

    #[tokio::test]
    async fn missing_refresh_token_is_an_error() {
        let b = Behavior { exchange: (200, r#"{"access_token":"ya29.a","expires_in":3599,"scope":"openid https://www.googleapis.com/auth/calendar"}"#.into()), ..Behavior::default() };
        let fake = fake_google::start(b).await;
        let (flow, redirect, state) = start_flow(&fake, Duration::from_secs(30)).await;
        let _ = client()
            .get(format!("{redirect}/?state={state}&code=c"))
            .send()
            .await
            .unwrap();
        assert!(matches!(flow.wait().await, Err(AppError::OAuth(_))));
    }

    #[tokio::test]
    async fn exchange_invalid_client_is_oauth_error() {
        let b = Behavior {
            exchange: (
                401,
                r#"{"error":"invalid_client","error_description":"Unauthorized"}"#.into(),
            ),
            ..Behavior::default()
        };
        let fake = fake_google::start(b).await;
        let (flow, redirect, state) = start_flow(&fake, Duration::from_secs(30)).await;
        let r = client()
            .get(format!("{redirect}/?state={state}&code=c"))
            .send()
            .await
            .unwrap();
        assert!(r.text().await.unwrap().contains("GOOGLE_CLIENT_ID"));
        assert!(matches!(flow.wait().await, Err(AppError::OAuth(m)) if m.contains("Desktop app")));
    }

    #[tokio::test]
    async fn cancel_is_prompt_and_closes_listener() {
        let fake = fake_google::start(Behavior::default()).await;
        let (flow, _redirect, _) = start_flow(&fake, Duration::from_secs(600)).await;
        let port = flow.port();
        let handle = flow.cancel_handle();
        let waiter = tokio::spawn(flow.wait());
        tokio::time::sleep(Duration::from_millis(20)).await;
        let started = std::time::Instant::now();
        handle.cancel();
        handle.cancel(); // idempotent
        let res = tokio::time::timeout(Duration::from_secs(2), waiter)
            .await
            .expect("wait() didn't return promptly");
        assert!(matches!(res.unwrap(), Err(AppError::Cancelled)));
        assert!(started.elapsed() < Duration::from_millis(500));
        assert!(TcpStream::connect(("127.0.0.1", port)).await.is_err());
    }

    #[tokio::test]
    async fn cancel_before_wait_and_drop_without_wait() {
        let fake = fake_google::start(Behavior::default()).await;
        let (flow, _, _) = start_flow(&fake, Duration::from_secs(600)).await;
        flow.cancel_handle().cancel();
        assert!(matches!(flow.wait().await, Err(AppError::Cancelled)));

        let (flow, _, _) = start_flow(&fake, Duration::from_secs(600)).await;
        let port = flow.port();
        drop(flow);
        tokio::time::sleep(Duration::from_millis(50)).await;
        assert!(TcpStream::connect(("127.0.0.1", port)).await.is_err());
    }

    #[tokio::test]
    async fn times_out() {
        let fake = fake_google::start(Behavior::default()).await;
        let (flow, _, _) = start_flow(&fake, Duration::from_millis(100)).await;
        assert!(matches!(flow.wait().await, Err(AppError::Timeout)));
    }

    #[tokio::test]
    async fn refresh_success_and_invalid_grant() {
        let fake = fake_google::start(Behavior::default()).await;
        let http = client();
        let t = refresh_access_token_at(&fake.endpoints.token, &cfg(), &http, "acc-1", "1//rt")
            .await
            .unwrap();
        assert_eq!(t.access_token, "ya29.refreshed");
        assert!(t.expires_at > Utc::now() + chrono::Duration::seconds(3000));
        let req = &fake.requests("/token")[0];
        assert_eq!(req.param("grant_type"), Some("refresh_token"));
        assert_eq!(req.param("refresh_token"), Some("1//rt"));
        assert_eq!(req.param("client_secret"), Some("csecret"));

        fake.behavior.lock().unwrap().refresh = (
            400,
            r#"{"error":"invalid_grant","error_description":"Token has been expired or revoked."}"#
                .into(),
        );
        let e = refresh_access_token_at(&fake.endpoints.token, &cfg(), &http, "acc-1", "1//rt")
            .await
            .unwrap_err();
        assert!(matches!(e, AppError::ReauthRequired(ref id) if id == "acc-1"));

        fake.behavior.lock().unwrap().refresh = (503, "upstream".into());
        let e = refresh_access_token_at(&fake.endpoints.token, &cfg(), &http, "acc-1", "1//rt")
            .await
            .unwrap_err();
        assert!(matches!(e, AppError::Network(_)));

        fake.behavior.lock().unwrap().refresh = (401, r#"{"error":"invalid_client"}"#.into());
        let e = refresh_access_token_at(&fake.endpoints.token, &cfg(), &http, "acc-1", "1//rt")
            .await
            .unwrap_err();
        assert!(matches!(e, AppError::OAuth(_)));

        // Token minted for a different OAuth client → reconnect (not a permanent generic error).
        fake.behavior.lock().unwrap().refresh = (
            401,
            r#"{"error":"unauthorized_client","error_description":"Unauthorized"}"#.into(),
        );
        let e = refresh_access_token_at(&fake.endpoints.token, &cfg(), &http, "acc-1", "1//rt")
            .await
            .unwrap_err();
        assert!(matches!(e, AppError::ReauthRequired(ref id) if id == "acc-1"));
    }

    #[tokio::test]
    async fn userinfo_failure_revokes_the_new_grant() {
        let b = Behavior {
            userinfo: (503, "{}".into()),
            ..Behavior::default()
        };
        let fake = fake_google::start(b).await;
        let (flow, redirect, state) = start_flow(&fake, Duration::from_secs(30)).await;
        let r = client()
            .get(format!("{redirect}/?state={state}&code=c"))
            .send()
            .await
            .unwrap();
        let body = r.text().await.unwrap();
        assert!(body.contains("Couldn"), "{body}");
        assert!(matches!(flow.wait().await, Err(AppError::Network(_))));
        let rv = fake.requests("/revoke");
        assert_eq!(rv.len(), 1);
        assert_eq!(rv[0].param("token"), Some("1//refresh"));
    }

    #[tokio::test]
    async fn cancel_during_exchange_finishes_then_revokes() {
        let b = Behavior {
            delay: Duration::from_millis(300),
            ..Behavior::default()
        };
        let fake = fake_google::start(b).await;
        let (flow, redirect, state) = start_flow(&fake, Duration::from_secs(30)).await;
        let handle = flow.cancel_handle();
        let waiter = tokio::spawn(flow.wait());
        let browser = tokio::spawn(
            client()
                .get(format!("{redirect}/?state={state}&code=c"))
                .send(),
        );
        // Cancel while the (delayed) token exchange is in flight.
        tokio::time::sleep(Duration::from_millis(100)).await;
        assert_eq!(fake.requests("/token").len(), 1);
        handle.cancel();
        assert!(matches!(waiter.await.unwrap(), Err(AppError::Cancelled)));
        // The browser still gets an answer (not a dropped connection)…
        let r = browser.await.unwrap().unwrap();
        assert!(r.text().await.unwrap().contains("Sign-in cancelled"));
        // …and the grant Google already issued is revoked.
        let rv = fake.requests("/revoke");
        assert_eq!(rv.len(), 1);
        assert_eq!(rv[0].param("token"), Some("1//refresh"));
    }

    #[tokio::test]
    async fn idle_connection_flood_does_not_block_the_callback() {
        let fake = fake_google::start(Behavior::default()).await;
        let (flow, redirect, state) = start_flow(&fake, Duration::from_secs(30)).await;
        let port = flow.port();
        let mut idle = Vec::new();
        for _ in 0..(MAX_LOOPBACK_READERS * 3) {
            idle.push(TcpStream::connect(("127.0.0.1", port)).await.unwrap());
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
        // Evicted connections were closed by the listener: reading them yields EOF.
        let mut closed = 0;
        for s in idle.iter_mut() {
            let mut b = [0u8; 1];
            if let Ok(Ok(0)) = tokio::time::timeout(Duration::from_millis(20), s.read(&mut b)).await
            {
                closed += 1;
            }
        }
        assert!(
            closed >= MAX_LOOPBACK_READERS * 2 - 1,
            "only {closed} idle connections were closed"
        );
        let r = client()
            .get(format!("{redirect}/?state={state}&code=c"))
            .send()
            .await
            .unwrap();
        assert_eq!(r.status().as_u16(), 200);
        assert!(flow.wait().await.is_ok());
    }

    #[tokio::test]
    async fn refresh_network_error() {
        // Nothing listens on port 9 of loopback in CI/dev.
        let e = refresh_access_token_at("http://127.0.0.1:9/token", &cfg(), &client(), "a", "r")
            .await
            .unwrap_err();
        assert!(matches!(e, AppError::Network(_)));
    }

    #[tokio::test]
    async fn revoke_sends_token_in_body() {
        let fake = fake_google::start(Behavior::default()).await;
        revoke_token_at(&fake.endpoints.revoke, &client(), "1//gone").await;
        let rv = fake.requests("/revoke");
        assert_eq!(rv[0].method, "POST");
        assert_eq!(rv[0].param("token"), Some("1//gone"));
    }
}
