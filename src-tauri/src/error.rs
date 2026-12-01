//! Unified error type. Serialized to the frontend as `{ kind, message }`.
use serde::{Serialize, Serializer};

#[derive(Debug, thiserror::Error)]
pub enum AppError {
    #[error("Google sign-in isn't configured. Add GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET to .env and restart Calenvyx.")]
    MissingCredentials,
    #[error("Sign-in was cancelled.")]
    Cancelled,
    #[error("Sign-in timed out. Please try again.")]
    Timeout,
    #[error("Another sign-in is already in progress.")]
    SignInInProgress,
    #[error("This Google account needs to be reconnected.")]
    ReauthRequired(String /* account id */),
    #[error("Not found: {0}")]
    NotFound(String),
    #[error("You don't have permission to change events in this calendar.")]
    ReadOnly,
    #[error("Google API error ({status}): {message}")]
    Google { status: u16, message: String },
    #[error("Network error: {0}")]
    Network(String),
    #[error("Storage error: {0}")]
    Storage(String),
    #[error("Keychain error: {0}")]
    Keychain(String),
    #[error("Sign-in failed: {0}")]
    OAuth(String),
    #[error("Invalid input: {0}")]
    Invalid(String),
    #[error("{0}")]
    Other(String),
}

pub type AppResult<T> = Result<T, AppError>;

impl AppError {
    pub fn kind(&self) -> &'static str {
        match self {
            AppError::MissingCredentials => "missingCredentials",
            AppError::Cancelled => "cancelled",
            AppError::Timeout => "timeout",
            AppError::SignInInProgress => "signInInProgress",
            AppError::ReauthRequired(_) => "reauthRequired",
            AppError::NotFound(_) => "notFound",
            AppError::ReadOnly => "readOnly",
            AppError::Google { .. } => "google",
            AppError::Network(_) => "network",
            AppError::Storage(_) => "storage",
            AppError::Keychain(_) => "keychain",
            AppError::OAuth(_) => "oauth",
            AppError::Invalid(_) => "invalid",
            AppError::Other(_) => "other",
        }
    }
}

impl Serialize for AppError {
    fn serialize<S: Serializer>(&self, s: S) -> Result<S::Ok, S::Error> {
        use serde::ser::SerializeStruct;
        let mut st = s.serialize_struct("AppError", 3)?;
        st.serialize_field("kind", self.kind())?;
        st.serialize_field("message", &self.to_string())?;
        let account_id = match self {
            AppError::ReauthRequired(id) => Some(id.as_str()),
            _ => None,
        };
        st.serialize_field("accountId", &account_id)?;
        st.end()
    }
}

impl From<reqwest::Error> for AppError {
    fn from(e: reqwest::Error) -> Self {
        AppError::Network(e.to_string())
    }
}
impl From<rusqlite::Error> for AppError {
    fn from(e: rusqlite::Error) -> Self {
        AppError::Storage(e.to_string())
    }
}
impl From<serde_json::Error> for AppError {
    fn from(e: serde_json::Error) -> Self {
        AppError::Other(format!("JSON: {e}"))
    }
}
impl From<std::io::Error> for AppError {
    fn from(e: std::io::Error) -> Self {
        AppError::Other(format!("IO: {e}"))
    }
}
