//! Global app state managed by Tauri. OWNER: data/sync agent.
use crate::{config, db, google, oauth, sync, tokens};
use std::sync::atomic::AtomicU64;
use std::sync::Arc;
use std::time::Duration;
use tauri::Manager;

pub const DB_FILE_NAME: &str = "calenvyx.sqlite3";
pub const USER_AGENT: &str = "Calenvyx/0.1";

pub struct AppState {
    pub oauth: Option<config::OAuthConfig>,
    pub http: reqwest::Client,
    pub db: db::Db,
    pub tokens: Arc<tokens::TokenManager>,
    pub google: google::GoogleClient,
    /// The in-flight sign-in (begin_sign_in stores it, await_sign_in takes it).
    pub pending_sign_in: tokio::sync::Mutex<Option<oauth::SignInFlow>>,
    pub sign_in_cancel: std::sync::Mutex<Option<oauth::CancelHandle>>,
    /// Bumped by every begin_sign_in, so a finishing await_sign_in only clears its own cancel handle.
    pub sign_in_seq: AtomicU64,
    /// Sync coordination: per-account locks, background trigger, on-demand range cache.
    pub sync: sync::SyncCoordinator,
}

impl AppState {
    /// Opens/migrates the SQLite DB at <app_data_dir>/calenvyx.sqlite3, loads OAuth config, builds clients.
    pub fn init(app: &tauri::AppHandle) -> Result<AppState, Box<dyn std::error::Error>> {
        let dir = app.path().app_data_dir()?;
        std::fs::create_dir_all(&dir)?;
        let db_path = dir.join(DB_FILE_NAME);
        log::info!("opening database at {}", db_path.display());
        let db = db::Db::open(&db_path)?;
        db.reset_transient_statuses()?;

        let oauth = config::load_oauth_config();
        if oauth.is_none() {
            log::warn!("Google OAuth client is not configured (GOOGLE_CLIENT_ID / GOOGLE_CLIENT_SECRET); sign-in disabled");
        }

        let http = reqwest::Client::builder()
            .user_agent(USER_AGENT)
            .timeout(Duration::from_secs(30))
            .connect_timeout(Duration::from_secs(10))
            .gzip(true)
            .build()?;
        let tokens = Arc::new(tokens::TokenManager::new(oauth.clone(), http.clone()));
        let google = google::GoogleClient::new(http.clone(), tokens.clone());

        Ok(AppState {
            oauth,
            http,
            db,
            tokens,
            google,
            pending_sign_in: tokio::sync::Mutex::new(None),
            sign_in_cancel: std::sync::Mutex::new(None),
            sign_in_seq: AtomicU64::new(0),
            sync: sync::SyncCoordinator::default(),
        })
    }
}
