//! Per-account access-token cache with automatic refresh. OWNER: auth agent.
//! Thread-safe; concurrent callers for the same account must not trigger parallel refreshes
//! (use a per-account tokio Mutex or single-flight). Refresh when < 60 s of validity remain.
//!
//! Layout: a std Mutex guards the account → slot map (held only briefly, never across `.await`); each slot is a
//! `tokio::sync::Mutex`, so a refresh holds that account's lock and concurrent callers simply wait for it and
//! then reuse the fresh token. The refresh token is read from the Keychain on first use (off the async
//! runtime via `spawn_blocking`) and kept in memory until `seed`/`forget`/an `invalid_grant`.
//! A failed Keychain read (locked keychain, the user clicking "Deny" on the access prompt, …) is remembered
//! for KEYCHAIN_RETRY_BACKOFF: callers in that window get the same error without touching the Keychain, so
//! the user sees one prompt per backoff period instead of one per calendar fetch / sync.
use crate::config::OAuthConfig;
use crate::error::{AppError, AppResult};
use crate::keychain;
use crate::oauth::{self, Endpoints};
use chrono::{DateTime, Utc};
use std::collections::HashMap;
use std::sync::Arc;
use std::time::{Duration, Instant};

/// Refresh when less than this much validity remains.
const REFRESH_MARGIN_SECS: i64 = 60;
/// How long a failed Keychain read is reused before the Keychain is asked (and may prompt) again.
const KEYCHAIN_RETRY_BACKOFF: Duration = Duration::from_secs(5 * 60);

/// Where refresh tokens live (the Keychain in the app; an in-memory map in tests).
pub(crate) trait RefreshTokenStore: Send + Sync + 'static {
    fn load(&self, account_id: &str) -> AppResult<Option<String>>;
    fn delete(&self, account_id: &str) -> AppResult<()>;
}

struct KeychainStore;

impl RefreshTokenStore for KeychainStore {
    fn load(&self, account_id: &str) -> AppResult<Option<String>> {
        keychain::load_refresh_token(account_id)
    }
    fn delete(&self, account_id: &str) -> AppResult<()> {
        keychain::delete_refresh_token(account_id)
    }
}

struct CachedAccess {
    token: String,
    expires_at: DateTime<Utc>,
}

impl CachedAccess {
    fn is_fresh(&self, now: DateTime<Utc>) -> bool {
        self.expires_at - now > chrono::Duration::seconds(REFRESH_MARGIN_SECS)
    }
}

#[derive(Default)]
struct Slot {
    access: Option<CachedAccess>,
    /// Cached copy of the Keychain refresh token (None = not loaded yet).
    refresh: Option<String>,
    /// Last failed Keychain read (when, message), to back off instead of re-prompting on every call.
    keychain_err: Option<(Instant, String)>,
}

type SlotRef = Arc<tokio::sync::Mutex<Slot>>;

pub struct TokenManager {
    cfg: Option<OAuthConfig>,
    http: reqwest::Client,
    endpoints: Endpoints,
    store: Arc<dyn RefreshTokenStore>,
    slots: std::sync::Mutex<HashMap<String, SlotRef>>,
}

impl TokenManager {
    pub fn new(cfg: Option<OAuthConfig>, http: reqwest::Client) -> Self {
        Self::with_parts(cfg, http, Endpoints::default(), Arc::new(KeychainStore))
    }

    pub(crate) fn with_parts(
        cfg: Option<OAuthConfig>,
        http: reqwest::Client,
        endpoints: Endpoints,
        store: Arc<dyn RefreshTokenStore>,
    ) -> Self {
        TokenManager {
            cfg,
            http,
            endpoints,
            store,
            slots: std::sync::Mutex::new(HashMap::new()),
        }
    }

    /// Valid access token for the account, refreshing from the Keychain refresh token when needed.
    /// Errors: MissingCredentials (no cfg), ReauthRequired(account_id) (no refresh token / invalid_grant).
    pub async fn access_token(&self, account_id: &str) -> AppResult<String> {
        let slot = self.slot(account_id);
        let mut s = slot.lock().await;
        if let Some(a) = &s.access {
            if a.is_fresh(Utc::now()) {
                return Ok(a.token.clone());
            }
        }
        let cfg = self.cfg.as_ref().ok_or(AppError::MissingCredentials)?;

        let refresh_token = match s.refresh.clone() {
            Some(rt) => rt,
            None => {
                if let Some((at, msg)) = &s.keychain_err {
                    if at.elapsed() < KEYCHAIN_RETRY_BACKOFF {
                        return Err(AppError::Keychain(msg.clone()));
                    }
                }
                let loaded = match self.load_refresh(account_id).await {
                    Ok(v) => {
                        s.keychain_err = None;
                        v
                    }
                    Err(e) => {
                        if let AppError::Keychain(msg) = &e {
                            log::warn!("Tokens: Keychain read failed for account {account_id}; not retrying for a while");
                            s.keychain_err = Some((Instant::now(), msg.clone()));
                        }
                        return Err(e);
                    }
                };
                match loaded {
                    Some(rt) => {
                        s.refresh = Some(rt.clone());
                        rt
                    }
                    None => {
                        log::warn!("Tokens: no saved refresh token for account {account_id}");
                        s.access = None;
                        return Err(AppError::ReauthRequired(account_id.to_owned()));
                    }
                }
            }
        };

        log::debug!("Tokens: refreshing access token for account {account_id}");
        match oauth::refresh_access_token_at(
            &self.endpoints.token,
            cfg,
            &self.http,
            account_id,
            &refresh_token,
        )
        .await
        {
            Ok(t) => {
                let token = t.access_token.clone();
                s.access = Some(CachedAccess {
                    token: t.access_token,
                    expires_at: t.expires_at,
                });
                Ok(token)
            }
            Err(e) => {
                s.access = None;
                if matches!(e, AppError::ReauthRequired(_)) {
                    // Re-read the Keychain next time: a reconnect may have stored a new refresh token.
                    s.refresh = None;
                }
                Err(e)
            }
        }
    }

    /// Seed the cache right after sign-in.
    pub async fn seed(&self, account_id: &str, access_token: String, expires_at: DateTime<Utc>) {
        let slot = self.slot(account_id);
        let mut s = slot.lock().await;
        s.access = Some(CachedAccess {
            token: access_token,
            expires_at,
        });
        // The sign-in just stored a (possibly new) refresh token in the Keychain: reload it lazily.
        s.refresh = None;
        s.keychain_err = None;
    }

    /// Drop the cached access token (e.g. after a 401) so the next call refreshes.
    pub async fn invalidate(&self, account_id: &str) {
        let slot = self.existing_slot(account_id);
        if let Some(slot) = slot {
            slot.lock().await.access = None;
        }
    }

    /// Forget the account entirely: cache + Keychain item, and best-effort revoke at Google.
    pub async fn forget(&self, account_id: &str) -> AppResult<()> {
        let removed = self.lock_slots().remove(account_id);
        // Wait for any in-flight refresh to finish, and reuse its in-memory refresh token.
        let cached = match removed {
            Some(slot) => {
                let mut s = slot.lock().await;
                s.access = None;
                s.refresh.take()
            }
            None => None,
        };
        let refresh_token = match cached {
            Some(rt) => Some(rt),
            None => self.load_refresh(account_id).await.unwrap_or_else(|e| {
                log::warn!("Tokens: couldn't read the refresh token of account {account_id} for revocation: {e}");
                None
            }),
        };
        if let Some(rt) = refresh_token {
            oauth::revoke_token_at(&self.endpoints.revoke, &self.http, &rt).await;
        }
        self.delete_refresh(account_id).await?;
        log::info!("Tokens: forgot account {account_id}");
        Ok(())
    }

    fn lock_slots(&self) -> std::sync::MutexGuard<'_, HashMap<String, SlotRef>> {
        self.slots
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    fn slot(&self, account_id: &str) -> SlotRef {
        self.lock_slots()
            .entry(account_id.to_owned())
            .or_default()
            .clone()
    }

    fn existing_slot(&self, account_id: &str) -> Option<SlotRef> {
        self.lock_slots().get(account_id).cloned()
    }

    async fn load_refresh(&self, account_id: &str) -> AppResult<Option<String>> {
        let store = self.store.clone();
        let id = account_id.to_owned();
        tokio::task::spawn_blocking(move || store.load(&id))
            .await
            .map_err(|e| AppError::Keychain(format!("Keychain read was interrupted ({e})")))?
    }

    async fn delete_refresh(&self, account_id: &str) -> AppResult<()> {
        let store = self.store.clone();
        let id = account_id.to_owned();
        tokio::task::spawn_blocking(move || store.delete(&id))
            .await
            .map_err(|e| AppError::Keychain(format!("Keychain delete was interrupted ({e})")))?
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::oauth::fake_google::{self, Behavior};
    use std::sync::Mutex;
    use std::time::Duration;

    #[derive(Default)]
    struct MemStore {
        items: Mutex<HashMap<String, String>>,
        loads: Mutex<usize>,
        /// Simulates a denied/locked Keychain.
        fail: Mutex<bool>,
    }

    impl RefreshTokenStore for MemStore {
        fn load(&self, account_id: &str) -> AppResult<Option<String>> {
            *self.loads.lock().unwrap() += 1;
            if *self.fail.lock().unwrap() {
                return Err(AppError::Keychain("denied (OSStatus -25293)".into()));
            }
            Ok(self.items.lock().unwrap().get(account_id).cloned())
        }
        fn delete(&self, account_id: &str) -> AppResult<()> {
            self.items.lock().unwrap().remove(account_id);
            Ok(())
        }
    }

    fn cfg() -> Option<OAuthConfig> {
        Some(OAuthConfig {
            client_id: "cid".into(),
            client_secret: "secret".into(),
        })
    }

    async fn setup(b: Behavior) -> (fake_google::FakeGoogle, Arc<MemStore>, Arc<TokenManager>) {
        let fake = fake_google::start(b).await;
        let store = Arc::new(MemStore::default());
        store
            .items
            .lock()
            .unwrap()
            .insert("acc".into(), "1//rt-acc".into());
        let http = reqwest::Client::builder().no_proxy().build().unwrap();
        let tm = Arc::new(TokenManager::with_parts(
            cfg(),
            http,
            fake.endpoints.clone(),
            store.clone(),
        ));
        (fake, store, tm)
    }

    #[tokio::test]
    async fn concurrent_callers_share_one_refresh() {
        let b = Behavior {
            delay: Duration::from_millis(150),
            ..Behavior::default()
        };
        let (fake, store, tm) = setup(b).await;
        let mut handles = Vec::new();
        for _ in 0..12 {
            let tm = tm.clone();
            handles.push(tokio::spawn(async move { tm.access_token("acc").await }));
        }
        for h in handles {
            assert_eq!(h.await.unwrap().unwrap(), "ya29.refreshed");
        }
        assert_eq!(fake.requests("/token").len(), 1);
        assert_eq!(*store.loads.lock().unwrap(), 1);
        assert_eq!(
            fake.requests("/token")[0].param("refresh_token"),
            Some("1//rt-acc")
        );

        // Cached now: no further request.
        tm.access_token("acc").await.unwrap();
        assert_eq!(fake.requests("/token").len(), 1);

        // invalidate → next call refreshes (refresh token stays cached in memory).
        tm.invalidate("acc").await;
        tm.access_token("acc").await.unwrap();
        assert_eq!(fake.requests("/token").len(), 2);
        assert_eq!(*store.loads.lock().unwrap(), 1);
    }

    #[tokio::test]
    async fn seed_is_used_until_close_to_expiry() {
        let (fake, _store, tm) = setup(Behavior::default()).await;
        tm.seed(
            "acc",
            "ya29.seeded".into(),
            Utc::now() + chrono::Duration::minutes(30),
        )
        .await;
        assert_eq!(tm.access_token("acc").await.unwrap(), "ya29.seeded");
        assert!(fake.requests("/token").is_empty());

        // < 60 s left → refresh.
        tm.seed(
            "acc",
            "ya29.stale".into(),
            Utc::now() + chrono::Duration::seconds(30),
        )
        .await;
        assert_eq!(tm.access_token("acc").await.unwrap(), "ya29.refreshed");
        assert_eq!(fake.requests("/token").len(), 1);
    }

    #[tokio::test]
    async fn reauth_and_missing_credentials() {
        let b = Behavior {
            refresh: (400, r#"{"error":"invalid_grant"}"#.into()),
            ..Behavior::default()
        };
        let (_fake, _store, tm) = setup(b).await;
        assert!(
            matches!(tm.access_token("acc").await, Err(AppError::ReauthRequired(id)) if id == "acc")
        );
        // No Keychain item at all.
        assert!(
            matches!(tm.access_token("other").await, Err(AppError::ReauthRequired(id)) if id == "other")
        );

        let http = reqwest::Client::new();
        let unconfigured = TokenManager::with_parts(
            None,
            http,
            Endpoints::default(),
            Arc::new(MemStore::default()),
        );
        assert!(matches!(
            unconfigured.access_token("acc").await,
            Err(AppError::MissingCredentials)
        ));
    }

    #[tokio::test]
    async fn keychain_failure_is_remembered_until_seed() {
        let (fake, store, tm) = setup(Behavior::default()).await;
        *store.fail.lock().unwrap() = true;
        let mut handles = Vec::new();
        for _ in 0..8 {
            let tm = tm.clone();
            handles.push(tokio::spawn(async move { tm.access_token("acc").await }));
        }
        for h in handles {
            assert!(matches!(h.await.unwrap(), Err(AppError::Keychain(m)) if m.contains("-25293")));
        }
        // One Keychain read (one prompt) for all concurrent callers, not one each.
        assert_eq!(*store.loads.lock().unwrap(), 1);
        assert!(fake.requests("/token").is_empty());

        // Within the backoff: still no new Keychain access, even once it would succeed.
        *store.fail.lock().unwrap() = false;
        assert!(matches!(
            tm.access_token("acc").await,
            Err(AppError::Keychain(_))
        ));
        assert_eq!(*store.loads.lock().unwrap(), 1);

        // A (re)connect seeds the slot and clears the backoff.
        tm.seed("acc", "ya29.stale".into(), Utc::now()).await;
        assert_eq!(tm.access_token("acc").await.unwrap(), "ya29.refreshed");
        assert_eq!(*store.loads.lock().unwrap(), 2);
    }

    #[tokio::test]
    async fn keychain_failure_backoff_expires() {
        let (_fake, store, tm) = setup(Behavior::default()).await;
        *store.fail.lock().unwrap() = true;
        assert!(tm.access_token("acc").await.is_err());
        *store.fail.lock().unwrap() = false;
        // Pretend the failure is older than the backoff.
        {
            let slot = tm.slot("acc");
            let mut s = slot.lock().await;
            let old = Instant::now().checked_sub(KEYCHAIN_RETRY_BACKOFF + Duration::from_secs(1));
            if let (Some((at, _)), Some(old)) = (s.keychain_err.as_mut(), old) {
                *at = old;
            } else {
                return; // monotonic clock too young to backdate; nothing to check
            }
        }
        assert_eq!(tm.access_token("acc").await.unwrap(), "ya29.refreshed");
        assert_eq!(*store.loads.lock().unwrap(), 2);
    }

    #[tokio::test]
    async fn forget_revokes_and_deletes() {
        let (fake, store, tm) = setup(Behavior::default()).await;
        tm.access_token("acc").await.unwrap();
        tm.forget("acc").await.unwrap();
        let rv = fake.requests("/revoke");
        assert_eq!(rv.len(), 1);
        assert_eq!(rv[0].param("token"), Some("1//rt-acc"));
        assert!(store.items.lock().unwrap().is_empty());
        // Cache gone too → no refresh token → reauth.
        assert!(matches!(
            tm.access_token("acc").await,
            Err(AppError::ReauthRequired(_))
        ));
        // Forgetting an unknown account is fine and revokes nothing.
        tm.forget("nobody").await.unwrap();
        assert_eq!(fake.requests("/revoke").len(), 1);
    }
}
