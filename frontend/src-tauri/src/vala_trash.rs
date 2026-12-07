//! Papelera: soft-delete con `deleted_at` en boards/items (sin tabla aparte).
//! Retención de 7 días para restaurar; después, borrado permanente.

use rusqlite::params;
use serde::Serialize;
use serde_json::Value;
use tauri::AppHandle;

use crate::vala_db::*;

#[derive(Serialize)]
pub struct TrashEntry {
    pub id: Option<String>,
    pub kind: String,
    pub year: i64,
    pub month: i64,
    pub content: Value,
    pub deleted_at: String,
}

#[derive(Serialize)]
pub struct PurgeResponse {
    pub items: i64,
    pub boards: i64,
}

fn within_retention(deleted_at: &str) -> bool {
    match chrono::DateTime::parse_from_rfc3339(deleted_at) {
        Ok(dt) => dt.with_timezone(&chrono::Utc) > chrono::Utc::now() - chrono::Duration::days(7),
        Err(_) => false,
    }
}

#[tauri::command]
pub fn vala_trash(app: AppHandle, owner: String) -> Result<Vec<TrashEntry>, String> {
    let conn = open_conn(&app)?;
    let cutoff = days_ago_iso(TRASH_RETENTION_DAYS);
    let mut out: Vec<TrashEntry> = Vec::new();

    // Tableros en papelera (id null, kind "board").
    let mut stmt = conn
        .prepare(
            "SELECT year, month, content, deleted_at FROM boards \
             WHERE owner = ?1 AND deleted_at IS NOT NULL AND deleted_at > ?2",
        )
        .map_err(|_| err(500, "No se pudo leer la papelera."))?;
    let rows = stmt
        .query_map(params![owner, cutoff], |r| {
            Ok((
                r.get::<_, i64>(0)?,
                r.get::<_, i64>(1)?,
                r.get::<_, String>(2)?,
                r.get::<_, String>(3)?,
            ))
        })
        .map_err(|_| err(500, "No se pudo leer la papelera."))?;
    for row in rows {
        if let Ok((year, month, content, deleted_at)) = row {
            out.push(TrashEntry {
                id: None,
                kind: "board".to_string(),
                year,
                month,
                content: parse_content(&content),
                deleted_at,
            });
        }
    }
    drop(stmt);

    // Items en papelera cuyo tablero padre NO está en papelera.
    let mut stmt = conn
        .prepare(
            "SELECT i.id, i.kind, i.year, i.month, i.content, i.deleted_at FROM items i \
             JOIN boards b ON b.owner = i.owner AND b.year = i.year AND b.month = i.month \
             WHERE i.owner = ?1 AND i.deleted_at IS NOT NULL AND i.deleted_at > ?2 \
             AND b.deleted_at IS NULL",
        )
        .map_err(|_| err(500, "No se pudo leer la papelera."))?;
    let rows = stmt
        .query_map(params![owner, cutoff], |r| {
            Ok((
                r.get::<_, String>(0)?,
                r.get::<_, String>(1)?,
                r.get::<_, i64>(2)?,
                r.get::<_, i64>(3)?,
                r.get::<_, String>(4)?,
                r.get::<_, String>(5)?,
            ))
        })
        .map_err(|_| err(500, "No se pudo leer la papelera."))?;
    for row in rows {
        if let Ok((id, kind, year, month, content, deleted_at)) = row {
            out.push(TrashEntry {
                id: Some(id),
                kind,
                year,
                month,
                content: parse_content(&content),
                deleted_at,
            });
        }
    }
    drop(stmt);

    out.sort_by(|a, b| b.deleted_at.cmp(&a.deleted_at));
    Ok(out)
}

#[tauri::command]
pub fn vala_restore_item(app: AppHandle, owner: String, id: String) -> Result<bool, String> {
    let conn = open_conn(&app)?;
    let row = conn.query_row(
        "SELECT i.deleted_at, b.deleted_at FROM items i \
         JOIN boards b ON b.owner = i.owner AND b.year = i.year AND b.month = i.month \
         WHERE i.id = ?1 AND i.owner = ?2",
        params![id, owner],
        |r| {
            Ok((
                r.get::<_, Option<String>>(0)?,
                r.get::<_, Option<String>>(1)?,
            ))
        },
    );
    let (deleted_at, board_deleted) = match row {
        Ok(v) => v,
        Err(rusqlite::Error::QueryReturnedNoRows) => {
            return Err(err(404, "Este contenido ya no está disponible."))
        }
        Err(_) => return Err(err(500, "No se pudo restaurar el elemento.")),
    };
    let deleted_at = match deleted_at {
        Some(v) => v,
        None => return Err(err(404, "Este contenido ya no está disponible.")),
    };
    if board_deleted.is_some() || !within_retention(&deleted_at) {
        return Err(err(404, "Este contenido ya no está disponible."));
    }
    conn.execute(
        "UPDATE items SET deleted_at = NULL WHERE id = ?1 AND owner = ?2",
        params![id, owner],
    )
    .map_err(|_| err(500, "No se pudo restaurar el elemento."))?;
    Ok(true)
}

#[tauri::command]
pub fn vala_restore_board(
    app: AppHandle,
    owner: String,
    year: i64,
    month: i64,
) -> Result<bool, String> {
    let conn = open_conn(&app)?;
    let deleted_at: Option<String> = conn
        .query_row(
            "SELECT deleted_at FROM boards WHERE owner = ?1 AND year = ?2 AND month = ?3",
            params![owner, year, month],
            |r| r.get(0),
        )
        .ok()
        .flatten();
    let deleted_at = match deleted_at {
        Some(v) => v,
        None => return Err(err(404, "Este contenido ya no está disponible.")),
    };
    if !within_retention(&deleted_at) {
        return Err(err(404, "Este contenido ya no está disponible."));
    }
    conn.execute(
        "UPDATE boards SET deleted_at = NULL WHERE owner = ?1 AND year = ?2 AND month = ?3",
        params![owner, year, month],
    )
    .map_err(|_| err(500, "No se pudo restaurar el tablero."))?;
    Ok(true)
}

/// Resetea un tablero en papelera: borra sus items y lo deja vacío y activo.
fn reset_trashed_board(
    conn: &rusqlite::Connection,
    owner: &str,
    year: i64,
    month: i64,
) -> Result<i64, String> {
    let items_deleted = conn
        .execute(
            "DELETE FROM items WHERE owner = ?1 AND year = ?2 AND month = ?3",
            params![owner, year, month],
        )
        .map_err(|_| err(500, "No se pudo vaciar la papelera."))?;
    conn.execute(
        "UPDATE boards SET content = '{}', deleted_at = NULL, reset_version = reset_version + 1 \
         WHERE owner = ?1 AND year = ?2 AND month = ?3 AND deleted_at IS NOT NULL",
        params![owner, year, month],
    )
    .map_err(|_| err(500, "No se pudo vaciar la papelera."))?;
    Ok(items_deleted as i64)
}

#[tauri::command]
pub fn vala_purge_expired(app: AppHandle, owner: String) -> Result<PurgeResponse, String> {
    let mut conn = open_conn(&app)?;
    let cutoff = days_ago_iso(TRASH_RETENTION_DAYS);
    let tx = conn
        .transaction()
        .map_err(|_| err(500, "No se pudo vaciar la papelera."))?;

    // Tableros vencidos: se borran sus items y se resetean.
    let mut stmt = tx
        .prepare(
            "SELECT year, month FROM boards \
             WHERE owner = ?1 AND deleted_at IS NOT NULL AND deleted_at <= ?2",
        )
        .map_err(|_| err(500, "No se pudo vaciar la papelera."))?;
    let rows = stmt
        .query_map(params![owner, cutoff], |r| {
            Ok((r.get::<_, i64>(0)?, r.get::<_, i64>(1)?))
        })
        .map_err(|_| err(500, "No se pudo vaciar la papelera."))?;
    let mut expired_boards: Vec<(i64, i64)> = Vec::new();
    for row in rows {
        if let Ok(v) = row {
            expired_boards.push(v);
        }
    }
    drop(stmt);
    let mut boards_count: i64 = 0;
    let mut items_count: i64 = 0;
    for (year, month) in expired_boards {
        items_count += reset_trashed_board(&tx, &owner, year, month)?;
        boards_count += 1;
    }
    // Items vencidos con tablero padre activo: borrado permanente.
    let expired_items = tx
        .execute(
            "DELETE FROM items WHERE owner = ?1 AND deleted_at IS NOT NULL AND deleted_at <= ?2",
            params![owner, cutoff],
        )
        .map_err(|_| err(500, "No se pudo vaciar la papelera."))?;
    items_count += expired_items as i64;
    tx.commit()
        .map_err(|_| err(500, "No se pudo vaciar la papelera."))?;
    Ok(PurgeResponse {
        items: items_count,
        boards: boards_count,
    })
}

#[tauri::command]
pub fn vala_empty_trash(app: AppHandle, owner: String) -> Result<PurgeResponse, String> {
    let mut conn = open_conn(&app)?;
    let tx = conn
        .transaction()
        .map_err(|_| err(500, "No se pudo vaciar la papelera."))?;
    let mut stmt = tx
        .prepare(
            "SELECT year, month FROM boards WHERE owner = ?1 AND deleted_at IS NOT NULL",
        )
        .map_err(|_| err(500, "No se pudo vaciar la papelera."))?;
    let rows = stmt
        .query_map(params![owner], |r| {
            Ok((r.get::<_, i64>(0)?, r.get::<_, i64>(1)?))
        })
        .map_err(|_| err(500, "No se pudo vaciar la papelera."))?;
    let mut trashed_boards: Vec<(i64, i64)> = Vec::new();
    for row in rows {
        if let Ok(v) = row {
            trashed_boards.push(v);
        }
    }
    drop(stmt);
    let mut boards_count: i64 = 0;
    let mut items_count: i64 = 0;
    for (year, month) in trashed_boards {
        items_count += reset_trashed_board(&tx, &owner, year, month)?;
        boards_count += 1;
    }
    let deleted_items = tx
        .execute(
            "DELETE FROM items WHERE owner = ?1 AND deleted_at IS NOT NULL",
            params![owner],
        )
        .map_err(|_| err(500, "No se pudo vaciar la papelera."))?;
    items_count += deleted_items as i64;
    tx.commit()
        .map_err(|_| err(500, "No se pudo vaciar la papelera."))?;
    Ok(PurgeResponse {
        items: items_count,
        boards: boards_count,
    })
}

#[tauri::command]
pub fn vala_delete_trash_item(app: AppHandle, owner: String, id: String) -> Result<bool, String> {
    let conn = open_conn(&app)?;
    let changed = conn
        .execute(
            "DELETE FROM items WHERE id = ?1 AND owner = ?2 AND deleted_at IS NOT NULL",
            params![id, owner],
        )
        .map_err(|_| err(500, "No se pudo eliminar el elemento."))?;
    Ok(changed > 0)
}

#[tauri::command]
pub fn vala_delete_trash_board(
    app: AppHandle,
    owner: String,
    year: i64,
    month: i64,
) -> Result<bool, String> {
    let mut conn = open_conn(&app)?;
    let is_trashed: i64 = conn
        .query_row(
            "SELECT COUNT(*) FROM boards WHERE owner = ?1 AND year = ?2 AND month = ?3 AND deleted_at IS NOT NULL",
            params![owner, year, month],
            |r| r.get(0),
        )
        .map_err(|_| err(500, "No se pudo eliminar el tablero."))?;
    if is_trashed == 0 {
        return Ok(false);
    }
    let tx = conn
        .transaction()
        .map_err(|_| err(500, "No se pudo eliminar el tablero."))?;
    reset_trashed_board(&tx, &owner, year, month)?;
    tx.commit()
        .map_err(|_| err(500, "No se pudo eliminar el tablero."))?;
    Ok(true)
}
