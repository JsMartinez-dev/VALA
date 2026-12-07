//! Medios: archivos en `<data>/media/<uuid>.<ext>` (nunca BLOB en SQLite),
//! con registro en la tabla `media` (checksum SHA-256, refcount).
//! Se valida la firma mágica real de los primeros bytes.

use base64::{engine::general_purpose::STANDARD as B64, Engine};
use rusqlite::params;
use serde::Serialize;
use std::fs;
use std::path::{Path, PathBuf};
use tauri::AppHandle;
use uuid::Uuid;

use crate::vala_db::*;

pub const MAX_MEDIA_BYTES: usize = 25 * 1024 * 1024; // 25 MiB
pub const ORPHAN_GRACE_DAYS: i64 = 1;

#[derive(Serialize)]
pub struct MediaStoreResponse {
    pub relative: String,
    pub size: i64,
    pub mime: String,
}

#[derive(Serialize)]
pub struct MediaResolveResponse {
    pub exists: bool,
    pub size: i64,
}

#[derive(Serialize)]
pub struct MediaOrphan {
    pub relative: String,
    pub size: i64,
    pub created_at: String,
}

fn mime_for_ext(ext: &str) -> Option<(&'static str, bool)> {
    // (mime, es_audio)
    match ext {
        "png" => Some(("image/png", false)),
        "jpg" | "jpeg" => Some(("image/jpeg", false)),
        "webp" => Some(("image/webp", false)),
        "gif" => Some(("image/gif", false)),
        "mp3" => Some(("audio/mpeg", true)),
        "m4a" => Some(("audio/mp4", true)),
        "aac" => Some(("audio/aac", true)),
        "ogg" => Some(("audio/ogg", true)),
        "opus" => Some(("audio/opus", true)),
        "wav" => Some(("audio/wav", true)),
        "flac" => Some(("audio/flac", true)),
        _ => None,
    }
}

/// Valida la firma mágica real según la extensión declarada.
fn magic_matches(ext: &str, bytes: &[u8]) -> bool {
    let starts = |prefix: &[u8]| bytes.len() >= prefix.len() && &bytes[..prefix.len()] == prefix;
    match ext {
        "png" => starts(&[0x89, 0x50, 0x4E, 0x47]),
        "jpg" | "jpeg" => starts(&[0xFF, 0xD8, 0xFF]),
        "gif" => starts(b"GIF8"),
        "webp" => {
            bytes.len() >= 12 && &bytes[0..4] == b"RIFF" && &bytes[8..12] == b"WEBP"
        }
        "mp3" => {
            starts(b"ID3")
                || starts(&[0xFF, 0xFB])
                || starts(&[0xFF, 0xF3])
                || starts(&[0xFF, 0xF2])
        }
        "m4a" => bytes.len() >= 8 && &bytes[4..8] == b"ftyp",
        "aac" => {
            (bytes.len() >= 8 && &bytes[4..8] == b"ftyp")
                || starts(&[0xFF, 0xF1])
                || starts(&[0xFF, 0xF9])
        }
        "ogg" | "opus" => starts(b"OggS"),
        "wav" => bytes.len() >= 12 && &bytes[0..4] == b"RIFF" && &bytes[8..12] == b"WAVE",
        "flac" => starts(b"fLaC"),
        _ => false,
    }
}

/// Valida que `relative` sea `media/<nombre>` o `thumbs/<nombre>` seguro.
pub fn validate_relative(relative: &str) -> Result<(String, String), String> {
    let (dir, name) = match relative.split_once('/') {
        Some((d, n)) => (d, n),
        None => return Err(err(422, "La ruta del archivo no es válida.")),
    };
    if dir != "media" && dir != "thumbs" {
        return Err(err(422, "La ruta del archivo no es válida."));
    }
    if name.is_empty()
        || name.contains('/')
        || name.contains('\\')
        || name.contains("..")
        || !name
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '.' || c == '-' || c == '_')
    {
        return Err(err(422, "La ruta del archivo no es válida."));
    }
    Ok((dir.to_string(), name.to_string()))
}

/// Ruta absoluta en disco para un `relative` ya validado.
pub fn media_abs_path(app: &AppHandle, relative: &str) -> Result<PathBuf, String> {
    let (dir, name) = validate_relative(relative)?;
    Ok(data_dir(app)?.join(dir).join(name))
}

/// Escapa `%`, `_` y `\` para un LIKE con el literal buscado.
fn like_escape(s: &str) -> String {
    s.replace('\\', "\\\\").replace('%', "\\%").replace('_', "\\_")
}

/// ¿Algún item o tablero ACTIVO del owner referencia `relative` en su contenido?
pub fn referenced_by_active(conn: &rusqlite::Connection, owner: &str, relative: &str) -> bool {
    let pattern = format!("%{}%", like_escape(relative));
    let in_items: i64 = conn
        .query_row(
            "SELECT COUNT(*) FROM items WHERE owner = ?1 AND deleted_at IS NULL AND content LIKE ?2 ESCAPE '\\'",
            params![owner, pattern],
            |r| r.get(0),
        )
        .unwrap_or(0);
    if in_items > 0 {
        return true;
    }
    let in_boards: i64 = conn
        .query_row(
            "SELECT COUNT(*) FROM boards WHERE owner = ?1 AND deleted_at IS NULL AND content LIKE ?2 ESCAPE '\\'",
            params![owner, pattern],
            |r| r.get(0),
        )
        .unwrap_or(0);
    in_boards > 0
}

/// ¿Algún item o tablero EN PAPELERA del owner referencia `relative`?
pub fn referenced_by_trash(conn: &rusqlite::Connection, owner: &str, relative: &str) -> bool {
    let pattern = format!("%{}%", like_escape(relative));
    let in_items: i64 = conn
        .query_row(
            "SELECT COUNT(*) FROM items WHERE owner = ?1 AND deleted_at IS NOT NULL AND content LIKE ?2 ESCAPE '\\'",
            params![owner, pattern],
            |r| r.get(0),
        )
        .unwrap_or(0);
    if in_items > 0 {
        return true;
    }
    let in_boards: i64 = conn
        .query_row(
            "SELECT COUNT(*) FROM boards WHERE owner = ?1 AND deleted_at IS NOT NULL AND content LIKE ?2 ESCAPE '\\'",
            params![owner, pattern],
            |r| r.get(0),
        )
        .unwrap_or(0);
    in_boards > 0
}

/// Suma los tamaños de los archivos de un directorio (sin seguir enlaces).
pub fn dir_bytes(dir: &Path) -> i64 {
    let mut total: i64 = 0;
    if let Ok(entries) = fs::read_dir(dir) {
        for entry in entries.flatten() {
            if let Ok(meta) = entry.metadata() {
                if meta.is_file() {
                    total += meta.len() as i64;
                }
            }
        }
    }
    total
}

#[tauri::command]
pub fn vala_media_store(
    app: AppHandle,
    owner: String,
    file_name: String,
    audio: bool,
    base64: String,
) -> Result<MediaStoreResponse, String> {
    let ext = Path::new(&file_name)
        .extension()
        .and_then(|e| e.to_str())
        .unwrap_or("")
        .to_lowercase();
    let (mime, is_audio) = match mime_for_ext(&ext) {
        Some(v) => v,
        None => {
            return Err(err(
                415,
                "Este formato de archivo no es compatible.",
            ))
        }
    };
    if is_audio != audio {
        return Err(err(
            415,
            "Este formato de archivo no es compatible.",
        ));
    }
    let bytes = B64
        .decode(base64.trim())
        .map_err(|_| err(422, "El archivo recibido no es válido."))?;
    if bytes.len() > MAX_MEDIA_BYTES {
        return Err(err(413, "El archivo supera el límite."));
    }
    if bytes.is_empty() || !magic_matches(&ext, &bytes) {
        return Err(err(
            415,
            "Este formato de archivo no es compatible.",
        ));
    }

    let dir = data_dir(&app)?;
    let relative = format!("media/{}.{}", Uuid::new_v4(), ext);
    let abs = dir.join(&relative);
    // Escritura atómica: temporal + renombre.
    let tmp = abs.with_extension(format!("{}.tmp", ext));
    fs::write(&tmp, &bytes).map_err(|_| err(500, "No se pudo guardar el archivo."))?;
    if let Err(_) = fs::rename(&tmp, &abs) {
        let _ = fs::remove_file(&tmp);
        return Err(err(500, "No se pudo guardar el archivo."));
    }

    let conn = match open_conn(&app) {
        Ok(conn) => conn,
        Err(error) => {
            let _ = fs::remove_file(&abs);
            return Err(error);
        }
    };
    let id = Uuid::new_v4().to_string();
    let kind = if is_audio { "audio" } else { "image" };
    conn.execute(
        "INSERT INTO media(id, owner, relative_path, kind, mime, size_bytes, checksum, refcount) \
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, 0)",
        params![id, owner, relative, kind, mime, bytes.len() as i64, sha256_hex(&bytes)],
    )
    .map_err(|_| {
        let _ = fs::remove_file(&abs);
        err(500, "No se pudo registrar el archivo.")
    })?;
    Ok(MediaStoreResponse {
        relative,
        size: bytes.len() as i64,
        mime: mime.to_string(),
    })
}

#[tauri::command]
pub fn vala_media_url(app: AppHandle, relative: String) -> Result<String, String> {
    // Se devuelve la ruta ABSOLUTA en disco; el frontend la pasa a
    // convertFileSrc() (plugin-fs / core). Ver informe.
    let abs = media_abs_path(&app, &relative)?;
    Ok(abs.to_string_lossy().to_string())
}

#[tauri::command]
pub fn vala_media_resolve(app: AppHandle, relative: String) -> Result<MediaResolveResponse, String> {
    let abs = media_abs_path(&app, &relative)?;
    match fs::metadata(&abs) {
        Ok(meta) if meta.is_file() => Ok(MediaResolveResponse {
            exists: true,
            size: meta.len() as i64,
        }),
        _ => Ok(MediaResolveResponse {
            exists: false,
            size: 0,
        }),
    }
}

#[tauri::command]
pub fn vala_media_delete(
    app: AppHandle,
    owner: String,
    relative: String,
) -> Result<bool, String> {
    let abs = media_abs_path(&app, &relative)?;
    let conn = open_conn(&app)?;
    let refcount: i64 = conn
        .query_row(
            "SELECT COALESCE(refcount, 0) FROM media WHERE owner = ?1 AND relative_path = ?2",
            params![owner, relative],
            |r| r.get(0),
        )
        .unwrap_or(0);
    let referenced = referenced_by_active(&conn, &owner, &relative);
    if referenced || refcount > 1 {
        if refcount > 0 {
            let _ = conn.execute(
                "UPDATE media SET refcount = refcount - 1 WHERE owner = ?1 AND relative_path = ?2",
                params![owner, relative],
            );
        }
        return Ok(false);
    }
    let _ = fs::remove_file(&abs);
    conn.execute(
        "DELETE FROM media WHERE owner = ?1 AND relative_path = ?2",
        params![owner, relative],
    )
    .map_err(|_| err(500, "No se pudo eliminar el archivo."))?;
    Ok(true)
}

#[tauri::command]
pub fn vala_media_orphans(app: AppHandle, owner: String) -> Result<Vec<MediaOrphan>, String> {
    let conn = open_conn(&app)?;
    let cutoff = days_ago_iso(ORPHAN_GRACE_DAYS);
    let mut stmt = conn
        .prepare(
            "SELECT relative_path, size_bytes, created_at FROM media \
             WHERE owner = ?1 AND created_at <= ?2 ORDER BY created_at ASC",
        )
        .map_err(|_| err(500, "No se pudieron revisar los archivos."))?;
    let rows = stmt
        .query_map(params![owner, cutoff], |r| {
            Ok((
                r.get::<_, String>(0)?,
                r.get::<_, i64>(1)?,
                r.get::<_, String>(2)?,
            ))
        })
        .map_err(|_| err(500, "No se pudieron revisar los archivos."))?;
    let mut out = Vec::new();
    for row in rows {
        if let Ok((relative, size, created_at)) = row {
            if !referenced_by_active(&conn, &owner, &relative) {
                out.push(MediaOrphan {
                    relative,
                    size,
                    created_at,
                });
            }
        }
    }
    Ok(out)
}

#[tauri::command]
pub fn vala_media_cleanup(app: AppHandle, owner: String) -> Result<i64, String> {
    let orphans = vala_media_orphans(app.clone(), owner.clone())?;
    let dir = data_dir(&app)?;
    let conn = open_conn(&app)?;
    let mut deleted: i64 = 0;
    for orphan in orphans {
        let (subdir, name) = match validate_relative(&orphan.relative) {
            Ok(v) => v,
            Err(_) => continue,
        };
        let _ = fs::remove_file(dir.join(subdir).join(name));
        let changed = conn
            .execute(
                "DELETE FROM media WHERE owner = ?1 AND relative_path = ?2",
                params![owner, orphan.relative],
            )
            .unwrap_or(0);
        if changed > 0 {
            deleted += 1;
        }
    }
    Ok(deleted)
}
