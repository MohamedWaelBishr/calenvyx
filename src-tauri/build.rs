// Embeds GOOGLE_CLIENT_ID / GOOGLE_CLIENT_SECRET from the project-root `.env` (if present) at
// compile time, so a bundled .app works without a .env next to it. Runtime `.env` still overrides
// in development (see config.rs).
fn main() {
    println!("cargo:rerun-if-changed=../.env");
    if let Ok(iter) = dotenvy::from_path_iter("../.env") {
        for item in iter.flatten() {
            let (k, v) = item;
            if k == "GOOGLE_CLIENT_ID" || k == "GOOGLE_CLIENT_SECRET" {
                println!("cargo:rustc-env=CALENVYX_EMBED_{k}={v}");
            }
        }
    }
    tauri_build::build()
}
