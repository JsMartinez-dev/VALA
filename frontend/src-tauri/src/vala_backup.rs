//! Copias de seguridad (.vala ZIP), exportación e importación de recuerdos.
//!
//! Los diálogos nativos usan `@tauri-apps/plugin-dialog` desde Rust.
//! La copia se escribe a un `.tmp` y se renombra (escritura atómica).

use rusqlite::params;
use serde::Serialize;
use serde_json::Value;
use std::fs;
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use tauri::AppHandle;
use tauri_plugin_dialog::{DialogExt, FilePath};
use uuid::Uuid;
use zip::write::SimpleFileOptions;
use zip::{CompressionMethod, ZipArchive, ZipWriter};

use crate::vala_board::fresh_item_id;
use crate::vala_db::*;
use crate::vala_media::validate_relative;

const MAX_IMPORT_BYTES: u64 = 50 * 1024 * 1024; // 50 MiB

#[derive(Serialize)]
pub struct BackupResponse {
    pub path: String,
    pub bytes: i64,
}

#[derive(Serialize)]
pub struct RestoreResponse {
    pub restored_files: i64,
    pub missing_media: Vec<String>,
}

#[derive(Serialize)]
pub struct ExportResponse {
    pub path: String,
    pub count: i64,
}

#[derive(Serialize)]
pub struct ImportResponse {
    pub imported_boards: i64,
    pub imported_items: i64,
    pub skipped: i64,
}

fn dialog_path(fp: FilePath) -> Result<PathBuf, String> {
    match fp.as_path() {
        Some(p) => Ok(p.to_path_buf()),
        None => Err(err(422, "La ubicación elegida no es válida.")),
    }
}

fn collect_files(dir: &Path, prefix: &str) -> Vec<(String, PathBuf)> {
    let mut out = Vec::new();
    if let Ok(entries) = fs::read_dir(dir) {
        for entry in entries.flatten() {
            let path = entry.path();
            if path.is_file() {
                if let Some(name) = path.file_name().and_then(|n| n.to_str()) {
                    out.push((format!("{}/{}", prefix, name), path));
                }
            }
        }
    }
    out.sort();
    out
}

fn write_zip_entry<W: Write + std::io::Seek>(
    zip: &mut ZipWriter<W>,
    arc_path: &str,
    data: &[u8],
) -> Result<(), String> {
    let options = SimpleFileOptions::default().compression_method(CompressionMethod::Deflated);
    zip.start_file(arc_path, options)
        .map_err(|_| err(500, "No se pudo crear la copia de seguridad."))?;
    zip.write_all(data)
        .map_err(|_| err(500, "No se pudo crear la copia de seguridad."))?;
    Ok(())
}

#[tauri::command]
pub fn vala_backup_create(app: AppHandle, owner: String) -> Result<BackupResponse, String> {
    let dir = data_dir(&app)?;
    // Copia consistente de la base: checkpoint WAL y copia del archivo.
    {
        let conn = open_conn(&app)?;
        let _ = conn.execute_batch("PRAGMA wal_checkpoint(TRUNCATE);");
    }
    let db_bytes = fs::read(dir.join("vala.db"))
        .map_err(|_| err(500, "No se pudo leer la base de datos."))?;

    let file_name = format!("vala-backup-{}.vala", chrono::Utc::now().format("%Y%m%d-%H%M%S"));
    let dest = match app
        .dialog()
        .file()
        .add_filter("Copia de seguridad de VALA", &["vala"])
        .set_file_name(&file_name)
        .blocking_save_file()
    {
        Some(fp) => dialog_path(fp)?,
        None => return Err(err(422, "No se eligió una ubicación para la copia.")),
    };

    let mut manifest_files: Vec<Value> = Vec::new();
    let mut entries: Vec<(String, Vec<u8>)> = Vec::new();
    entries.push(("vala.db".to_string(), db_bytes));
    for (arc, path) in collect_files(&dir.join("media"), "media") {
        if let Ok(data) = fs::read(&path) {
            entries.push((arc, data));
        }
    }
    for (arc, path) in collect_files(&dir.join("thumbs"), "thumbs") {
        if let Ok(data) = fs::read(&path) {
            entries.push((arc, data));
        }
    }
    for (arc, data) in &entries {
        manifest_files.push(serde_json::json!({
            "path": arc,
            "sha256": sha256_hex(data),
            "size": data.len(),
        }));
    }
    let version = schema_version(&open_conn(&app)?);
    let manifest = serde_json::json!({
        "format": "vala-backup",
        "format_version": 1,
        "app_version": env!("CARGO_PKG_VERSION"),
        "schema_version": version,
        "owner": owner,
        "created_at": now_iso(),
        "files": manifest_files,
    });
    let manifest_text = serde_json::to_string_pretty(&manifest)
        .map_err(|_| err(500, "No se pudo crear la copia de seguridad."))?;

    let tmp = dest.with_extension("vala.tmp");
    let file = fs::File::create(&tmp)
        .map_err(|_| err(500, "No se pudo crear la copia de seguridad."))?;
    let mut zip = ZipWriter::new(file);
    write_zip_entry(&mut zip, "manifest.json", manifest_text.as_bytes())?;
    for (arc, data) in &entries {
        write_zip_entry(&mut zip, arc, data)?;
    }
    zip.finish()
        .map_err(|_| err(500, "No se pudo crear la copia de seguridad."))?;
    fs::rename(&tmp, &dest).map_err(|_| err(500, "No se pudo crear la copia de seguridad."))?;
    let bytes = fs::metadata(&dest)
        .map(|m| m.len() as i64)
        .unwrap_or(0);
    Ok(BackupResponse {
        path: dest.to_string_lossy().to_string(),
        bytes,
    })
}

#[tauri::command]
pub fn vala_backup_restore(app: AppHandle, owner: String) -> Result<RestoreResponse, String> {
    let _ = owner; // La restauración reemplaza los datos locales del dispositivo.
    let dir = data_dir(&app)?;
    let src = match app
        .dialog()
        .file()
        .add_filter("Copia de seguridad de VALA", &["vala"])
        .blocking_pick_file()
    {
        Some(fp) => dialog_path(fp)?,
        None => return Err(err(422, "No se eligió ninguna copia de seguridad.")),
    };
    let file = fs::File::open(&src)
        .map_err(|_| err(422, "No se pudo abrir la copia de seguridad."))?;
    let mut archive = ZipArchive::new(file)
        .map_err(|_| err(422, "La copia de seguridad no es un archivo válido."))?;

    // 1. Validar manifest.
    let manifest: Value = {
        let mut entry = archive
            .by_name("manifest.json")
            .map_err(|_| err(422, "La copia de seguridad no tiene manifiesto."))?;
        let mut text = String::new();
        entry
            .read_to_string(&mut text)
            .map_err(|_| err(422, "La copia de seguridad no es válida."))?;
        serde_json::from_str(&text)
            .map_err(|_| err(422, "La copia de seguridad no es válida."))?
    };
    if manifest.get("format").and_then(|v| v.as_str()) != Some("vala-backup")
        || manifest.get("format_version").and_then(|v| v.as_i64()) != Some(1)
    {
        return Err(err(422, "La copia de seguridad no es válida."));
    }
    let manifest_files = manifest
        .get("files")
        .and_then(|v| v.as_array())
        .cloned()
        .unwrap_or_default();

    // 2. Verificar checksums ANTES de tocar los datos. La base es obligatoria;
    //    los medios que falten o fallen se anotan en missing_media y se saltan.
    let mut missing_media: Vec<String> = Vec::new();
    let mut db_ok = false;
    for entry in &manifest_files {
        let path = entry.get("path").and_then(|v| v.as_str()).unwrap_or("");
        let expected = entry.get("sha256").and_then(|v| v.as_str()).unwrap_or("");
        if path == "vala.db" {
            match archive.by_name(path) {
                Ok(mut e) => {
                    let mut data = Vec::new();
                    if e.read_to_end(&mut data).is_ok() && ct_eq(&sha256_hex(&data), expected) {
                        db_ok = true;
                    }
                }
                Err(_) => {}
            }
        } else if path.starts_with("media/") || path.starts_with("thumbs/") {
            let ok = match archive.by_name(path) {
                Ok(mut e) => {
                    let mut data = Vec::new();
                    e.read_to_end(&mut data).is_ok() && ct_eq(&sha256_hex(&data), expected)
                }
                Err(_) => false,
            };
            if !ok {
                missing_media.push(path.to_string());
            }
        }
    }
    if !db_ok {
        return Err(err(
            422,
            "La copia de seguridad está dañada: la base de datos no es válida.",
        ));
    }

    // 3. Copia de seguridad previa de la base actual.
    {
        let conn = open_conn(&app)?;
        let _ = conn.execute_batch("PRAGMA wal_checkpoint(TRUNCATE);");
    }
    let backups_dir = dir.join("backups");
    let _ = fs::create_dir_all(&backups_dir);
    let stamp = chrono::Utc::now().format("%Y%m%d-%H%M%S").to_string();
    let _ = fs::copy(
        dir.join("vala.db"),
        backups_dir.join(format!("pre-restore-{}.db", stamp)),
    );

    // 4. Extraer a un directorio temporal y reemplazar.
    let tmp_dir = dir.join(format!("restore-tmp-{}", Uuid::new_v4()));
    let _ = fs::create_dir_all(&tmp_dir);
    let restore_result = (|| -> Result<i64, String> {
        let mut restored: i64 = 0;
        for i in 0..archive.len() {
            let mut entry = archive
                .by_index(i)
                .map_err(|_| err(422, "La copia de seguridad no es válida."))?;
            let name = entry.name().to_string();
            if name == "manifest.json" || missing_media.iter().any(|m| m == &name) {
                continue;
            }
            if name.ends_with('/') {
                continue;
            }
            // Solo rutas conocidas: vala.db, media/*, thumbs/*.
            if name != "vala.db" {
                if validate_relative(&name).is_err() {
                    continue;
                }
            }
            let target = tmp_dir.join(&name);
            if let Some(parent) = target.parent() {
                fs::create_dir_all(parent)
                    .map_err(|_| err(500, "No se pudo restaurar la copia."))?;
            }
            let mut out = fs::File::create(&target)
                .map_err(|_| err(500, "No se pudo restaurar la copia."))?;
            std::io::copy(&mut entry, &mut out)
                .map_err(|_| err(500, "No se pudo restaurar la copia."))?;
            restored += 1;
        }
        // Reemplazar la base (con WAL limpio).
        let new_db = tmp_dir.join("vala.db");
        if new_db.exists() {
            let _ = fs::remove_file(dir.join("vala.db-wal"));
            let _ = fs::remove_file(dir.join("vala.db-shm"));
            fs::copy(&new_db, dir.join("vala.db"))
                .map_err(|_| err(500, "No se pudo restaurar la base de datos."))?;
        }
        for sub in ["media", "thumbs"] {
            let extracted = tmp_dir.join(sub);
            if extracted.is_dir() {
                let _ = fs::remove_dir_all(dir.join(sub));
                fs::rename(&extracted, dir.join(sub))
                    .map_err(|_| err(500, "No se pudo restaurar los archivos."))?;
            }
        }
        Ok(restored)
    })();
    let _ = fs::remove_dir_all(&tmp_dir);
    let restored = restore_result?;
    // Validar/migrar el esquema restaurado.
    let _ = open_conn(&app)?;
    Ok(RestoreResponse {
        restored_files: restored,
        missing_media,
    })
}

#[tauri::command]
pub fn vala_export_memories(app: AppHandle, owner: String) -> Result<ExportResponse, String> {
    let conn = open_conn(&app)?;
    let mut years_out: Vec<Value> = Vec::new();
    let mut count: i64 = 0;
    let mut stmt = conn
        .prepare("SELECT year FROM years WHERE owner = ?1 ORDER BY year ASC")
        .map_err(|_| err(500, "No se pudieron exportar los recuerdos."))?;
    let year_rows = stmt
        .query_map(params![owner], |r| r.get::<_, i64>(0))
        .map_err(|_| err(500, "No se pudieron exportar los recuerdos."))?;
    let mut years: Vec<i64> = Vec::new();
    for row in year_rows {
        if let Ok(y) = row {
            years.push(y);
        }
    }
    drop(stmt);
    for year in years {
        let mut boards_out: Vec<Value> = Vec::new();
        let mut bstmt = conn
            .prepare(
                "SELECT month, content FROM boards \
                 WHERE owner = ?1 AND year = ?2 AND deleted_at IS NULL ORDER BY month ASC",
            )
            .map_err(|_| err(500, "No se pudieron exportar los recuerdos."))?;
        let brows = bstmt
            .query_map(params![owner, year], |r| {
                Ok((r.get::<_, i64>(0)?, r.get::<_, String>(1)?))
            })
            .map_err(|_| err(500, "No se pudieron exportar los recuerdos."))?;
        let mut boards: Vec<(i64, String)> = Vec::new();
        for row in brows {
            if let Ok(v) = row {
                boards.push(v);
            }
        }
        drop(bstmt);
        for (month, content) in boards {
            let mut items_out: Vec<Value> = Vec::new();
            let mut istmt = conn
                .prepare(
                    "SELECT id, kind, version, content FROM items \
                     WHERE owner = ?1 AND year = ?2 AND month = ?3 AND deleted_at IS NULL \
                     ORDER BY created_at DESC, id ASC",
                )
                .map_err(|_| err(500, "No se pudieron exportar los recuerdos."))?;
            let irows = istmt
                .query_map(params![owner, year, month], |r| {
                    Ok((
                        r.get::<_, String>(0)?,
                        r.get::<_, String>(1)?,
                        r.get::<_, i64>(2)?,
                        r.get::<_, String>(3)?,
                    ))
                })
                .map_err(|_| err(500, "No se pudieron exportar los recuerdos."))?;
            for row in irows {
                if let Ok((id, kind, version, content)) = row {
                    count += 1;
                    items_out.push(serde_json::json!({
                        "id": id, "kind": kind, "version": version,
                        "content": parse_content(&content),
                    }));
                }
            }
            drop(istmt);
            boards_out.push(serde_json::json!({
                "month": month,
                "content": parse_content(&content),
                "items": items_out,
            }));
        }
        years_out.push(serde_json::json!({ "year": year, "boards": boards_out }));
    }
    let export = serde_json::json!({
        "format": "vala-export",
        "format_version": 1,
        "exported_at": now_iso(),
        "owner": owner,
        "years": years_out,
    });
    let text = serde_json::to_string_pretty(&export)
        .map_err(|_| err(500, "No se pudieron exportar los recuerdos."))?;
    let file_name = format!("vala-recuerdos-{}.json", chrono::Utc::now().format("%Y%m%d-%H%M%S"));
    let dest = match app
        .dialog()
        .file()
        .add_filter("Recuerdos de VALA", &["json"])
        .set_file_name(&file_name)
        .blocking_save_file()
    {
        Some(fp) => dialog_path(fp)?,
        None => return Err(err(422, "No se eligió una ubicación para exportar.")),
    };
    let tmp = dest.with_extension("json.tmp");
    fs::write(&tmp, text.as_bytes())
        .map_err(|_| err(500, "No se pudieron exportar los recuerdos."))?;
    fs::rename(&tmp, &dest).map_err(|_| err(500, "No se pudieron exportar los recuerdos."))?;
    Ok(ExportResponse {
        path: dest.to_string_lossy().to_string(),
        count,
    })
}

#[tauri::command]
pub fn vala_import_memories(app: AppHandle, owner: String) -> Result<ImportResponse, String> {
    let src = match app
        .dialog()
        .file()
        .add_filter("Recuerdos de VALA", &["json"])
        .blocking_pick_file()
    {
        Some(fp) => dialog_path(fp)?,
        None => return Err(err(422, "No se eligió ningún archivo para importar.")),
    };
    let meta = fs::metadata(&src)
        .map_err(|_| err(422, "No se pudo abrir el archivo elegido."))?;
    if meta.len() > MAX_IMPORT_BYTES {
        return Err(err(413, "El archivo supera el límite."));
    }
    let text = fs::read_to_string(&src)
        .map_err(|_| err(422, "El archivo elegido no es válido."))?;
    let data: Value = serde_json::from_str(&text)
        .map_err(|_| err(422, "El archivo elegido no es válido."))?;
    if data.get("format").and_then(|v| v.as_str()) != Some("vala-export")
        || data.get("format_version").and_then(|v| v.as_i64()) != Some(1)
    {
        return Err(err(422, "El archivo elegido no es una exportación de VALA."));
    }
    let years = match data.get("years").and_then(|v| v.as_array()) {
        Some(y) => y.clone(),
        None => return Err(err(422, "El archivo elegido no es válido.")),
    };

    let mut conn = open_conn(&app)?;
    let mut imported_boards: i64 = 0;
    let mut imported_items: i64 = 0;
    let mut skipped: i64 = 0;

    for year_v in &years {
        let year = match year_v.get("year").and_then(|v| v.as_i64()) {
            Some(y) if (1..=9999).contains(&y) => y,
            _ => {
                skipped += 1;
                continue;
            }
        };
        let boards = match year_v.get("boards").and_then(|v| v.as_array()) {
            Some(b) => b.clone(),
            None => {
                skipped += 1;
                continue;
            }
        };
        for board_v in &boards {
            let month = match board_v.get("month").and_then(|v| v.as_i64()) {
                Some(m) if (1..=12).contains(&m) => m,
                _ => {
                    skipped += 1;
                    continue;
                }
            };
            let board_content = match board_v.get("content") {
                Some(c) if c.is_object() => c.clone(),
                _ => {
                    skipped += 1;
                    continue;
                }
            };
            let items = board_v
                .get("items")
                .and_then(|v| v.as_array())
                .cloned()
                .unwrap_or_default();

            let tx = match conn.transaction() {
                Ok(t) => t,
                Err(_) => {
                    skipped += 1;
                    continue;
                }
            };
            // Crear el año (y sus 12 tableros) si falta.
            let year_exists: i64 = tx
                .query_row(
                    "SELECT COUNT(*) FROM years WHERE owner = ?1 AND year = ?2",
                    params![owner, year],
                    |r| r.get(0),
                )
                .unwrap_or(0);
            if year_exists == 0 {
                if tx
                    .execute(
                        "INSERT INTO years(owner, year) VALUES (?1, ?2)",
                        params![owner, year],
                    )
                    .is_err()
                {
                    skipped += 1;
                    continue;
                }
                for m in 1..=12 {
                    let _ = tx.execute(
                        "INSERT OR IGNORE INTO boards(owner, year, month, version, reset_version, content) \
                         VALUES (?1, ?2, ?3, 0, 0, '{}')",
                        params![owner, year, m],
                    );
                }
            }
            // Si el tablero está en papelera, se salta el tablero completo.
            let board_state: Option<(String, Option<String>)> = tx
                .query_row(
                    "SELECT content, deleted_at FROM boards WHERE owner = ?1 AND year = ?2 AND month = ?3",
                    params![owner, year, month],
                    |r| Ok((r.get::<_, String>(0)?, r.get::<_, Option<String>>(1)?)),
                )
                .ok();
            let (existing_content, deleted_at) = match board_state {
                Some(v) => v,
                None => {
                    skipped += 1;
                    continue;
                }
            };
            if deleted_at.is_some() {
                skipped += 1 + items.len() as i64;
                continue;
            }
            // Combina, no reemplaza: solo se escribe el contenido si el
            // tablero está vacío.
            let mut board_imported = false;
            if existing_content.trim() == "{}" {
                if let Ok(text) = serde_json::to_string(&board_content) {
                    if tx
                        .execute(
                            "UPDATE boards SET content = ?1, version = version + 1 \
                             WHERE owner = ?2 AND year = ?3 AND month = ?4",
                            params![text, owner, year, month],
                        )
                        .is_ok()
                    {
                        board_imported = true;
                    }
                }
            }
            let mut items_ok: i64 = 0;
            for item_v in &items {
                let id = match item_v.get("id").and_then(|v| v.as_str()) {
                    Some(s) if !s.is_empty() => s.to_string(),
                    _ => {
                        skipped += 1;
                        continue;
                    }
                };
                let kind = match item_v.get("kind").and_then(|v| v.as_str()) {
                    Some(s) if !s.is_empty() => s.to_string(),
                    _ => {
                        skipped += 1;
                        continue;
                    }
                };
                let content = match item_v.get("content") {
                    Some(c) => c.clone(),
                    None => {
                        skipped += 1;
                        continue;
                    }
                };
                let content_text = match serde_json::to_string(&content) {
                    Ok(t) if t.chars().count() <= MAX_CONTENT_CHARS => t,
                    _ => {
                        skipped += 1;
                        continue;
                    }
                };
                let version = item_v
                    .get("version")
                    .and_then(|v| v.as_i64())
                    .unwrap_or(1)
                    .max(1);
                let new_id = fresh_item_id(&tx, &id);
                match tx.execute(
                    "INSERT INTO items(id, owner, year, month, kind, version, content) \
                     VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)",
                    params![new_id, owner, year, month, kind, version, content_text],
                ) {
                    Ok(_) => items_ok += 1,
                    Err(_) => skipped += 1,
                }
            }
            if board_imported {
                imported_boards += 1;
            }
            imported_items += items_ok;
            if tx.commit().is_err() {
                skipped += 1;
            }
        }
    }
    Ok(ImportResponse {
        imported_boards,
        imported_items,
        skipped,
    })
}
