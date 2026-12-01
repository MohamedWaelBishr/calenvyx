//! OAuth client configuration. OWNER: auth agent.
//! Sources: process env, runtime `.env` files (debug builds only), and values embedded at compile time by
//! build.rs (`CALENVYX_EMBED_GOOGLE_CLIENT_ID` / `CALENVYX_EMBED_GOOGLE_CLIENT_SECRET` via `option_env!`).
//! Empty strings count as missing. For each key the first non-empty value wins:
//!
//! Debug builds (`pnpm tauri dev`, `cargo run`, tests):
//!   1. process environment,
//!   2. `.env` in the current directory, then each ancestor directory (nearest first) — this covers both
//!      `pnpm tauri dev` (CWD = project root) and `cargo run` from `src-tauri/` (finds `../.env`),
//!   3. compile-time embedded values.
//!
//! Release builds (the bundled app):
//!   1. compile-time embedded values,
//!   2. process environment (only used when nothing was embedded).
//!
//! `.env` files are never read at runtime in release builds: a bundled app started from a terminal inside
//! some unrelated project must not silently switch OAuth clients (refresh tokens are bound to the client
//! that issued them, so every connected account would stop syncing).
//!
//! Implementation note: `.env` files are parsed with dotenvy's iterator API instead of `dotenvy::dotenv()`
//! so the process environment is never mutated from a multi-threaded app.

use std::collections::HashMap;
use std::path::{Path, PathBuf};

pub const ENV_CLIENT_ID: &str = "GOOGLE_CLIENT_ID";
pub const ENV_CLIENT_SECRET: &str = "GOOGLE_CLIENT_SECRET";

#[derive(Clone)]
pub struct OAuthConfig {
    pub client_id: String,
    pub client_secret: String,
}

impl std::fmt::Debug for OAuthConfig {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("OAuthConfig")
            .field("client_id", &self.client_id)
            .field("client_secret", &"<redacted>")
            .finish()
    }
}

/// Returns None when credentials are not configured (app then runs in "not configured" mode).
pub fn load_oauth_config() -> Option<OAuthConfig> {
    let embedded_id = option_env!("CALENVYX_EMBED_GOOGLE_CLIENT_ID");
    let embedded_secret = option_env!("CALENVYX_EMBED_GOOGLE_CLIENT_SECRET");

    let cfg = if cfg!(debug_assertions) {
        let cwd = std::env::current_dir().ok();
        let dotenv_files = cwd.as_deref().map(dotenv_candidates).unwrap_or_default();
        let dotenv_maps: Vec<HashMap<String, String>> =
            dotenv_files.iter().filter_map(|p| read_dotenv(p)).collect();
        resolve(
            |k| std::env::var(k).ok(),
            &dotenv_maps,
            embedded_id,
            embedded_secret,
        )
    } else {
        resolve_release(|k| std::env::var(k).ok(), embedded_id, embedded_secret)
    };
    match &cfg {
        Some(c) => log::info!("Google OAuth client configured (client id …{})", tail(&c.client_id, 24)),
        None => log::warn!("Google OAuth client not configured: set {ENV_CLIENT_ID} and {ENV_CLIENT_SECRET} in .env"),
    }
    cfg
}

/// Pure resolution logic (unit-tested without touching the real environment).
fn resolve(
    env: impl Fn(&str) -> Option<String>,
    dotenv_maps: &[HashMap<String, String>],
    embedded_id: Option<&str>,
    embedded_secret: Option<&str>,
) -> Option<OAuthConfig> {
    let lookup = |key: &str, embedded: Option<&str>| -> Option<String> {
        non_empty(env(key))
            .or_else(|| {
                dotenv_maps
                    .iter()
                    .find_map(|m| non_empty(m.get(key).cloned()))
            })
            .or_else(|| non_empty(embedded.map(str::to_owned)))
    };
    let client_id = lookup(ENV_CLIENT_ID, embedded_id)?;
    let client_secret = lookup(ENV_CLIENT_SECRET, embedded_secret)?;
    Some(OAuthConfig {
        client_id,
        client_secret,
    })
}

/// Release builds: the embedded client wins; the process environment only fills in when nothing was
/// embedded. Both values come from the same source so a half-overridden pair can't mix two clients.
fn resolve_release(
    env: impl Fn(&str) -> Option<String>,
    embedded_id: Option<&str>,
    embedded_secret: Option<&str>,
) -> Option<OAuthConfig> {
    let embedded = |v: Option<&str>| non_empty(v.map(str::to_owned));
    if let (Some(client_id), Some(client_secret)) =
        (embedded(embedded_id), embedded(embedded_secret))
    {
        return Some(OAuthConfig {
            client_id,
            client_secret,
        });
    }
    let client_id = non_empty(env(ENV_CLIENT_ID))?;
    let client_secret = non_empty(env(ENV_CLIENT_SECRET))?;
    Some(OAuthConfig {
        client_id,
        client_secret,
    })
}

fn non_empty(v: Option<String>) -> Option<String> {
    v.map(|s| s.trim().to_owned()).filter(|s| !s.is_empty())
}

/// `<dir>/.env` for `start` and each of its ancestors, nearest first, keeping only existing files.
fn dotenv_candidates(start: &Path) -> Vec<PathBuf> {
    start
        .ancestors()
        .map(|d| d.join(".env"))
        .filter(|p| p.is_file())
        .collect()
}

fn read_dotenv(path: &Path) -> Option<HashMap<String, String>> {
    match dotenvy::from_path_iter(path) {
        Ok(iter) => {
            let mut map = HashMap::new();
            for item in iter {
                match item {
                    Ok((k, v)) => {
                        map.insert(k, v);
                    }
                    Err(e) => {
                        // dotenvy's parse errors only quote the offending line number, not values.
                        log::warn!("Ignoring malformed line in {}: {e}", path.display());
                    }
                }
            }
            Some(map)
        }
        Err(e) => {
            log::warn!("Couldn't read {}: {e}", path.display());
            None
        }
    }
}

/// Last `n` chars of a (non-secret) client id, for log lines.
fn tail(s: &str, n: usize) -> &str {
    let count = s.chars().count();
    if count <= n {
        return s;
    }
    let skip = count - n;
    s.char_indices()
        .nth(skip)
        .map(|(i, _)| &s[i..])
        .unwrap_or(s)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn map(pairs: &[(&str, &str)]) -> HashMap<String, String> {
        pairs
            .iter()
            .map(|(k, v)| (k.to_string(), v.to_string()))
            .collect()
    }

    #[test]
    fn env_wins_over_dotenv_and_embedded() {
        let env = |k: &str| match k {
            ENV_CLIENT_ID => Some(" env-id ".into()),
            ENV_CLIENT_SECRET => Some("env-secret".into()),
            _ => None,
        };
        let maps = [map(&[
            (ENV_CLIENT_ID, "file-id"),
            (ENV_CLIENT_SECRET, "file-secret"),
        ])];
        let cfg = resolve(env, &maps, Some("emb-id"), Some("emb-secret")).unwrap();
        assert_eq!(cfg.client_id, "env-id");
        assert_eq!(cfg.client_secret, "env-secret");
    }

    #[test]
    fn empty_values_fall_through_per_key() {
        let env = |k: &str| match k {
            ENV_CLIENT_ID => Some("   ".into()),
            _ => None,
        };
        let maps = [
            map(&[(ENV_CLIENT_ID, ""), (ENV_CLIENT_SECRET, "near-secret")]),
            map(&[(ENV_CLIENT_ID, "far-id"), (ENV_CLIENT_SECRET, "far-secret")]),
        ];
        let cfg = resolve(env, &maps, None, None).unwrap();
        assert_eq!(cfg.client_id, "far-id");
        assert_eq!(cfg.client_secret, "near-secret");
    }

    #[test]
    fn embedded_fallback_and_missing() {
        let cfg = resolve(|_| None, &[], Some("emb-id"), Some("emb-secret")).unwrap();
        assert_eq!(cfg.client_id, "emb-id");
        assert!(resolve(|_| None, &[], Some("emb-id"), Some("")).is_none());
        assert!(resolve(|_| None, &[], None, None).is_none());
    }

    #[test]
    fn finds_dotenv_in_ancestor_directory() {
        let root = std::env::temp_dir().join(format!("calenvyx-cfg-{}", uuid::Uuid::new_v4()));
        let child = root.join("src-tauri");
        std::fs::create_dir_all(&child).unwrap();
        std::fs::write(
            root.join(".env"),
            "GOOGLE_CLIENT_ID=abc.apps.googleusercontent.com\nGOOGLE_CLIENT_SECRET=\"s3cret\"\n",
        )
        .unwrap();
        let found = dotenv_candidates(&child);
        assert_eq!(found.first(), Some(&root.join(".env")));
        let maps: Vec<_> = found.iter().filter_map(|p| read_dotenv(p)).collect();
        let cfg = resolve(|_| None, &maps, None, None).unwrap();
        assert_eq!(cfg.client_id, "abc.apps.googleusercontent.com");
        assert_eq!(cfg.client_secret, "s3cret");
        assert!(!format!("{cfg:?}").contains("s3cret"));
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn release_prefers_embedded_and_ignores_partial_env() {
        let env = |k: &str| match k {
            ENV_CLIENT_ID => Some("env-id".into()),
            ENV_CLIENT_SECRET => Some("env-secret".into()),
            _ => None,
        };
        let cfg = resolve_release(env, Some("emb-id"), Some("emb-secret")).unwrap();
        assert_eq!(
            (cfg.client_id.as_str(), cfg.client_secret.as_str()),
            ("emb-id", "emb-secret")
        );
        // Nothing embedded → the process environment configures the app.
        let cfg = resolve_release(env, None, Some(" ")).unwrap();
        assert_eq!(
            (cfg.client_id.as_str(), cfg.client_secret.as_str()),
            ("env-id", "env-secret")
        );
        assert!(resolve_release(|_| None, Some("emb-id"), None).is_none());
    }

    #[test]
    fn tail_is_char_safe() {
        assert_eq!(tail("abcdef", 3), "def");
        assert_eq!(tail("ab", 3), "ab");
    }
}
