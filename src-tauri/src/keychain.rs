//! Refresh-token storage in the macOS Keychain (generic password items). OWNER: auth agent.
//! service = "dev.calenvyx.app.google-oauth", account = <Account.id>.
//! Use the `security-framework` crate (passwords::{set_generic_password, get_generic_password,
//! delete_generic_password}). On non-macOS targets compile a fallback that returns AppError::Keychain.
//!
//! These calls are synchronous and may block (e.g. while macOS shows a Keychain access prompt), so async
//! callers should run them via `tokio::task::spawn_blocking` (TokenManager does).
use crate::error::AppResult;

pub const SERVICE: &str = "dev.calenvyx.app.google-oauth";

pub fn save_refresh_token(account_id: &str, refresh_token: &str) -> AppResult<()> {
    imp::save(SERVICE, account_id, refresh_token)
}

/// Ok(None) when no item exists.
pub fn load_refresh_token(account_id: &str) -> AppResult<Option<String>> {
    imp::load(SERVICE, account_id)
}

/// Idempotent: deleting a missing item is Ok(()).
pub fn delete_refresh_token(account_id: &str) -> AppResult<()> {
    imp::delete(SERVICE, account_id)
}

#[cfg(target_os = "macos")]
mod imp {
    use crate::error::{AppError, AppResult};
    use security_framework::base::Error as SecError;
    use security_framework::passwords::{
        delete_generic_password, generic_password, set_generic_password, PasswordOptions,
    };

    /// errSecItemNotFound
    const ERR_SEC_ITEM_NOT_FOUND: i32 = -25300;

    fn map_err(op: &str, e: SecError) -> AppError {
        let msg = e.message().unwrap_or_else(|| "unknown error".to_owned());
        AppError::Keychain(format!(
            "couldn't {op} the saved Google sign-in ({msg}, OSStatus {})",
            e.code()
        ))
    }

    pub fn save(service: &str, account: &str, secret: &str) -> AppResult<()> {
        if account.is_empty() {
            return Err(AppError::Keychain("missing account id".into()));
        }
        set_generic_password(service, account, secret.as_bytes())
            .map_err(|e| map_err("save", e))?;
        log::debug!("Keychain: saved refresh token for account {account}");
        Ok(())
    }

    pub fn load(service: &str, account: &str) -> AppResult<Option<String>> {
        match generic_password(PasswordOptions::new_generic_password(service, account)) {
            Ok(bytes) => String::from_utf8(bytes)
                .map(Some)
                .map_err(|_| AppError::Keychain("the saved Google sign-in is corrupted".into())),
            Err(e) if e.code() == ERR_SEC_ITEM_NOT_FOUND => Ok(None),
            Err(e) => Err(map_err("read", e)),
        }
    }

    pub fn delete(service: &str, account: &str) -> AppResult<()> {
        match delete_generic_password(service, account) {
            Ok(()) => {
                log::debug!("Keychain: deleted refresh token for account {account}");
                Ok(())
            }
            Err(e) if e.code() == ERR_SEC_ITEM_NOT_FOUND => Ok(()),
            Err(e) => Err(map_err("delete", e)),
        }
    }
}

#[cfg(not(target_os = "macos"))]
mod imp {
    use crate::error::{AppError, AppResult};

    fn unsupported() -> AppError {
        AppError::Keychain("secure token storage is only available on macOS".into())
    }

    pub fn save(_service: &str, _account: &str, _secret: &str) -> AppResult<()> {
        Err(unsupported())
    }

    pub fn load(_service: &str, _account: &str) -> AppResult<Option<String>> {
        Err(unsupported())
    }

    pub fn delete(_service: &str, _account: &str) -> AppResult<()> {
        Err(unsupported())
    }
}

#[cfg(all(test, target_os = "macos"))]
mod tests {
    use super::imp;

    /// Touches the real login Keychain (may show a prompt), so it only runs on demand:
    /// `cargo test keychain -- --ignored`
    #[test]
    #[ignore]
    fn roundtrip_in_real_keychain() {
        let service = "dev.calenvyx.app.google-oauth.test";
        let account = format!("test-{}", uuid::Uuid::new_v4());
        assert_eq!(imp::load(service, &account).unwrap(), None);
        imp::save(service, &account, "1//first").unwrap();
        assert_eq!(
            imp::load(service, &account).unwrap().as_deref(),
            Some("1//first")
        );
        imp::save(service, &account, "1//second").unwrap();
        assert_eq!(
            imp::load(service, &account).unwrap().as_deref(),
            Some("1//second")
        );
        imp::delete(service, &account).unwrap();
        assert_eq!(imp::load(service, &account).unwrap(), None);
        imp::delete(service, &account).unwrap(); // idempotent
    }
}
