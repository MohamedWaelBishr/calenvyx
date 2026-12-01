//! Calenvyx backend entry point. Module ownership:
//!   error.rs, models.rs ............ shared contracts (do not change shapes without updating src/lib/types.ts)
//!   config.rs, keychain.rs, oauth.rs, tokens.rs ... auth agent
//!   state.rs, db.rs, google.rs, sync.rs, reminders.rs, commands.rs, lib.rs ... data/sync agent
pub mod commands;
pub mod config;
pub mod db;
pub mod error;
pub mod google;
pub mod keychain;
pub mod models;
pub mod oauth;
pub mod reminders;
pub mod state;
pub mod sync;
pub mod tokens;

use tauri::Manager;

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let _ = env_logger::Builder::from_env(
        env_logger::Env::default().default_filter_or("info,calenvyx_lib=debug"),
    )
    .try_init();

    tauri::Builder::default()
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_notification::init())
        .setup(|app| {
            let state = state::AppState::init(app.handle())?;
            app.manage(state);
            sync::start_background_sync(app.handle().clone());
            reminders::start(app.handle().clone());
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            commands::get_app_status,
            commands::list_accounts,
            commands::begin_sign_in,
            commands::await_sign_in,
            commands::cancel_sign_in,
            commands::remove_account,
            commands::list_calendars,
            commands::update_calendar,
            commands::list_events,
            commands::get_event,
            commands::create_event,
            commands::update_event,
            commands::delete_event,
            commands::respond_to_event,
            commands::sync_now,
            commands::get_settings,
            commands::update_settings,
        ])
        .run(tauri::generate_context!())
        .expect("error while running Calenvyx");
}
