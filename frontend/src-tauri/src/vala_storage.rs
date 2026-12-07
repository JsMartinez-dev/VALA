//! Información de almacenamiento, datos de la app y apertura de la carpeta.

use rusqlite::params;
use serde::Serialize;
use std::fs;
use tauri::AppHandle;

use crate::vala_db::*;
use crate::vala_media::{dir_bytes, referenced_by_active, referenced_by_trash};

#[derive(Serialize)]
pub struct InitResponse {
    pub schema_version: i64,
    pub data_dir: String,
}

#[derive(Serialize)]
pub struct StorageInfo {
    pub data_dir: String,
    pub schema_version: i64,
    pub app_version: String,
    pub db_bytes: i64,
    pub media_bytes: i64,
    pub thumbs_bytes: i64,
    pub trash_bytes: i64,
    pub total_bytes: i64,
}

#[derive(Serialize)]
pub struct AppInfo {
    pub app_version: String,
    pub schema_version: i64,
    pub data_dir: String,
}

#[tauri::command]
pub fn vala_init(app: AppHandle) -> Result<InitResponse, String> {
    let conn = open_conn(&app)?;
    let version = schema_version(&conn);
    Ok(InitResponse {
        schema_version: version,
        data_dir: data_dir(&app)?.to_string_lossy().to_string(),
    })
}

#[tauri::command]
pub fn vala_storage_info(app: AppHandle, owner: String) -> Result<StorageInfo, String> {
    let dir = data_dir(&app)?;
    let conn = open_conn(&app)?;
    let version = schema_version(&conn);
    let db_bytes = fs::metadata(dir.join("vala.db"))
        .map(|m| m.len() as i64)
        .unwrap_or(0)
        + fs::metadata(dir.join("vala.db-wal"))
            .map(|m| m.len() as i64)
            .unwrap_or(0);
    let media_bytes = dir_bytes(&dir.join("media"));
    let thumbs_bytes = dir_bytes(&dir.join("thumbs"));
    // trash_bytes: medios referenciados SOLO por contenido en papelera.
    let mut trash_bytes: i64 = 0;
    let mut stmt = conn
        .prepare("SELECT relative_path, size_bytes FROM media WHERE owner = ?1")
        .map_err(|_| err(500, "No se pudo leer la información de almacenamiento."))?;
    let rows = stmt
        .query_map(params![owner], |r| {
            Ok((r.get::<_, String>(0)?, r.get::<_, i64>(1)?))
        })
        .map_err(|_| err(500, "No se pudo leer la información de almacenamiento."))?;
    for row in rows {
        if let Ok((relative, size)) = row {
            if !referenced_by_active(&conn, &owner, &relative)
                && referenced_by_trash(&conn, &owner, &relative)
            {
                trash_bytes += size;
            }
        }
    }
    drop(stmt);
    Ok(StorageInfo {
        data_dir: dir.to_string_lossy().to_string(),
        schema_version: version,
        app_version: env!("CARGO_PKG_VERSION").to_string(),
        db_bytes,
        media_bytes,
        thumbs_bytes,
        trash_bytes,
        total_bytes: db_bytes + media_bytes + thumbs_bytes,
    })
}

#[tauri::command]
pub fn vala_open_data_dir(app: AppHandle) -> Result<bool, String> {
    let dir = data_dir(&app)?;
    let result = if cfg!(target_os = "windows") {
        std::process::Command::new("explorer").arg(&dir).spawn()
    } else if cfg!(target_os = "macos") {
        std::process::Command::new("open").arg(&dir).spawn()
    } else {
        std::process::Command::new("xdg-open").arg(&dir).spawn()
    };
    match result {
        Ok(_) => Ok(true),
        Err(_) => Err(err(500, "No se pudo abrir la carpeta de datos.")),
    }
}

#[tauri::command]
pub fn vala_app_info(app: AppHandle) -> Result<AppInfo, String> {
    let conn = open_conn(&app)?;
    Ok(AppInfo {
        app_version: env!("CARGO_PKG_VERSION").to_string(),
        schema_version: schema_version(&conn),
        data_dir: data_dir(&app)?.to_string_lossy().to_string(),
    })
}
