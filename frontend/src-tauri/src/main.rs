#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod desktop_url;
mod vala_auth;
mod vala_backup;
mod vala_board;
mod vala_db;
mod vala_drafts;
mod vala_media;
mod vala_storage;
mod vala_trash;

use tauri::{webview::NewWindowResponse, Manager, WebviewWindowBuilder};

fn main() {
    tauri::Builder::default()
        .plugin(tauri_plugin_fs::init())
        .plugin(tauri_plugin_sql::Builder::default().build())
        .plugin(tauri_plugin_dialog::init())
        .setup(|app| {
            let config = app.config();
            let window = config.app.windows[0].clone();

            // Prepara la base local (migraciones) sin bloquear el arranque si falla:
            // el frontend reintentará con vala_init().
            if let Ok(dir) = app.path().app_local_data_dir() {
                let _ = app
                    .handle()
                    .asset_protocol_scope()
                    .allow_directory(dir.join("media"), true);
                let _ = app
                    .handle()
                    .asset_protocol_scope()
                    .allow_directory(dir.join("thumbs"), true);
                if let Err(e) = vala_db::open_conn(app.handle()) {
                    eprintln!("VALA: no se pudo preparar la base local: {}", e);
                }
            }

            WebviewWindowBuilder::from_config(app.handle(), &window)?
                .on_new_window(|_, _| NewWindowResponse::Deny)
                .build()?;
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            vala_storage::vala_init,
            vala_auth::vala_register,
            vala_auth::vala_login,
            vala_auth::vala_recover,
            vala_auth::vala_change_password,
            vala_auth::vala_me,
            vala_auth::vala_logout,
            vala_board::vala_years,
            vala_board::vala_create_year,
            vala_board::vala_months,
            vala_board::vala_board,
            vala_board::vala_get_item,
            vala_board::vala_edit_board,
            vala_board::vala_save_item,
            vala_board::vala_delete_item,
            vala_board::vala_delete_board,
            vala_board::vala_clear_board,
            vala_trash::vala_trash,
            vala_trash::vala_restore_item,
            vala_trash::vala_restore_board,
            vala_trash::vala_purge_expired,
            vala_trash::vala_empty_trash,
            vala_trash::vala_delete_trash_item,
            vala_trash::vala_delete_trash_board,
            vala_drafts::vala_draft_get,
            vala_drafts::vala_draft_put,
            vala_drafts::vala_draft_delete,
            vala_drafts::vala_draft_list,
            vala_media::vala_media_store,
            vala_media::vala_media_url,
            vala_media::vala_media_resolve,
            vala_media::vala_media_delete,
            vala_media::vala_media_orphans,
            vala_media::vala_media_cleanup,
            vala_storage::vala_storage_info,
            vala_backup::vala_backup_create,
            vala_backup::vala_backup_restore,
            vala_backup::vala_export_memories,
            vala_backup::vala_import_memories,
            vala_storage::vala_open_data_dir,
            vala_storage::vala_app_info,
        ])
        .run(tauri::generate_context!())
        .expect("No se pudo iniciar VALA");
}
