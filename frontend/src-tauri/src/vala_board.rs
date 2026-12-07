//! Años, meses, tableros y elementos del diario.

use rusqlite::params;
use serde::Serialize;
use serde_json::Value;
use tauri::AppHandle;
use uuid::Uuid;

use crate::vala_db::*;

#[derive(Serialize)]
pub struct MonthEntry {
    pub month: i64,
    pub content: Value,
    pub deleted_at: Option<String>,
}

#[derive(Serialize)]
pub struct BoardItem {
    pub id: String,
    pub kind: String,
    pub version: i64,
    pub content: Value,
}

#[derive(Serialize)]
pub struct BoardResponse {
    pub version: i64,
    pub reset_version: i64,
    pub content: Value,
    pub items: Vec<BoardItem>,
}

fn board_row(
    conn: &rusqlite::Connection,
    owner: &str,
    year: i64,
    month: i64,
) -> Result<Option<(i64, i64, String, Option<String>)>, String> {
    let row = conn.query_row(
        "SELECT version, reset_version, content, deleted_at FROM boards \
         WHERE owner = ?1 AND year = ?2 AND month = ?3",
        params![owner, year, month],
        |r| {
            Ok((
                r.get::<_, i64>(0)?,
                r.get::<_, i64>(1)?,
                r.get::<_, String>(2)?,
                r.get::<_, Option<String>>(3)?,
            ))
        },
    );
    match row {
        Ok(v) => Ok(Some(v)),
        Err(rusqlite::Error::QueryReturnedNoRows) => Ok(None),
        Err(_) => Err(err(500, "No se pudo leer el tablero.")),
    }
}

fn validate_year_month(year: i64, month: i64) -> Result<(), String> {
    if !(1..=9999).contains(&year) {
        return Err(err(422, "El año debe estar entre 1 y 9999."));
    }
    if !(1..=12).contains(&month) {
        return Err(err(422, "El mes debe estar entre 1 y 12."));
    }
    Ok(())
}

#[tauri::command]
pub fn vala_years(app: AppHandle, owner: String) -> Result<Vec<i64>, String> {
    let conn = open_conn(&app)?;
    let mut stmt = conn
        .prepare("SELECT year FROM years WHERE owner = ?1 ORDER BY year DESC")
        .map_err(|_| err(500, "No se pudieron leer los años."))?;
    let rows = stmt
        .query_map(params![owner], |r| r.get::<_, i64>(0))
        .map_err(|_| err(500, "No se pudieron leer los años."))?;
    let mut out = Vec::new();
    for row in rows {
        if let Ok(y) = row {
            out.push(y);
        }
    }
    Ok(out)
}

#[tauri::command]
pub fn vala_create_year(app: AppHandle, owner: String, year: i64) -> Result<bool, String> {
    if !(1..=9999).contains(&year) {
        return Err(err(422, "El año debe estar entre 1 y 9999."));
    }
    if owner.trim().is_empty() {
        return Err(err(422, "Revisa los datos introducidos."));
    }
    let mut conn = open_conn(&app)?;
    let tx = conn
        .transaction()
        .map_err(|_| err(500, "No se pudo crear el año."))?;
    let exists: i64 = tx
        .query_row(
            "SELECT COUNT(*) FROM years WHERE owner = ?1 AND year = ?2",
            params![owner, year],
            |r| r.get(0),
        )
        .map_err(|_| err(500, "No se pudo crear el año."))?;
    if exists > 0 {
        return Err(err(409, "Ese año ya existe."));
    }
    tx.execute(
        "INSERT INTO years(owner, year) VALUES (?1, ?2)",
        params![owner, year],
    )
    .map_err(|_| err(500, "No se pudo crear el año."))?;
    for month in 1..=12 {
        tx.execute(
            "INSERT INTO boards(owner, year, month, version, reset_version, content) \
             VALUES (?1, ?2, ?3, 0, 0, '{}')",
            params![owner, year, month],
        )
        .map_err(|_| err(500, "No se pudo crear el año."))?;
    }
    tx.commit()
        .map_err(|_| err(500, "No se pudo crear el año."))?;
    Ok(true)
}

#[tauri::command]
pub fn vala_months(app: AppHandle, owner: String, year: i64) -> Result<Vec<MonthEntry>, String> {
    let conn = open_conn(&app)?;
    let mut stmt = conn
        .prepare(
            "SELECT month, content, deleted_at FROM boards \
             WHERE owner = ?1 AND year = ?2 ORDER BY month ASC",
        )
        .map_err(|_| err(500, "No se pudieron leer los meses."))?;
    let rows = stmt
        .query_map(params![owner, year], |r| {
            Ok((
                r.get::<_, i64>(0)?,
                r.get::<_, String>(1)?,
                r.get::<_, Option<String>>(2)?,
            ))
        })
        .map_err(|_| err(500, "No se pudieron leer los meses."))?;
    let mut out = Vec::new();
    for row in rows {
        if let Ok((month, content, deleted_at)) = row {
            out.push(MonthEntry {
                month,
                content: strip_blocks(parse_content(&content)),
                deleted_at,
            });
        }
    }
    Ok(out)
}

#[tauri::command]
pub fn vala_board(
    app: AppHandle,
    owner: String,
    year: i64,
    month: i64,
    overview: bool,
) -> Result<BoardResponse, String> {
    validate_year_month(year, month)?;
    let conn = open_conn(&app)?;
    let (version, reset_version, content_text, deleted_at) =
        match board_row(&conn, &owner, year, month)? {
            Some(v) => v,
            None => return Err(err(404, "Este contenido ya no está disponible.")),
        };
    if deleted_at.is_some() {
        return Err(err(404, "Este contenido ya no está disponible."));
    }
    let content = parse_content(&content_text);
    let content = if overview { strip_blocks(content) } else { content };

    let mut stmt = conn
        .prepare(
            "SELECT id, kind, version, content FROM items \
             WHERE owner = ?1 AND year = ?2 AND month = ?3 AND deleted_at IS NULL \
             ORDER BY created_at DESC, id ASC",
        )
        .map_err(|_| err(500, "No se pudo leer el tablero."))?;
    let rows = stmt
        .query_map(params![owner, year, month], |r| {
            Ok((
                r.get::<_, String>(0)?,
                r.get::<_, String>(1)?,
                r.get::<_, i64>(2)?,
                r.get::<_, String>(3)?,
            ))
        })
        .map_err(|_| err(500, "No se pudo leer el tablero."))?;
    let mut items = Vec::new();
    for row in rows {
        if let Ok((id, kind, version, content_text)) = row {
            let content = parse_content(&content_text);
            let content = if overview && (kind == "entry" || kind == "page") {
                match content.get("title") {
                    Some(title) => serde_json::json!({ "title": title }),
                    None => serde_json::json!({}),
                }
            } else {
                content
            };
            items.push(BoardItem {
                id,
                kind,
                version,
                content,
            });
        }
    }
    Ok(BoardResponse {
        version,
        reset_version,
        content,
        items,
    })
}

#[tauri::command]
pub fn vala_get_item(
    app: AppHandle,
    owner: String,
    year: i64,
    month: i64,
    id: String,
) -> Result<BoardItem, String> {
    validate_year_month(year, month)?;
    let conn = open_conn(&app)?;
    let row = conn.query_row(
        "SELECT id, kind, version, content FROM items \
         WHERE id = ?1 AND owner = ?2 AND year = ?3 AND month = ?4 AND deleted_at IS NULL",
        params![id, owner, year, month],
        |r| {
            Ok((
                r.get::<_, String>(0)?,
                r.get::<_, String>(1)?,
                r.get::<_, i64>(2)?,
                r.get::<_, String>(3)?,
            ))
        },
    );
    match row {
        Ok((id, kind, version, content)) => Ok(BoardItem {
            id,
            kind,
            version,
            content: parse_content(&content),
        }),
        Err(rusqlite::Error::QueryReturnedNoRows) => {
            Err(err(404, "Este contenido ya no está disponible."))
        }
        Err(_) => Err(err(500, "No se pudo leer el elemento.")),
    }
}

#[tauri::command]
pub fn vala_edit_board(
    app: AppHandle,
    owner: String,
    year: i64,
    month: i64,
    version: i64,
    reset_version: i64,
    content: Value,
) -> Result<i64, String> {
    validate_year_month(year, month)?;
    let text = content_string(&content)?;
    let conn = open_conn(&app)?;
    let (current_version, current_reset, _c, deleted_at) =
        match board_row(&conn, &owner, year, month)? {
            Some(v) => v,
            None => return Err(err(404, "Este contenido ya no está disponible.")),
        };
    if deleted_at.is_some() {
        return Err(err(404, "Este contenido ya no está disponible."));
    }
    if current_version != version || current_reset != reset_version {
        return Err(err(409, "El contenido cambió en otra sesión."));
    }
    conn.execute(
        "UPDATE boards SET content = ?1, version = version + 1 \
         WHERE owner = ?2 AND year = ?3 AND month = ?4 AND deleted_at IS NULL",
        params![text, owner, year, month],
    )
    .map_err(|_| err(500, "No se pudo guardar el tablero."))?;
    Ok(version + 1)
}

#[tauri::command]
pub fn vala_save_item(
    app: AppHandle,
    owner: String,
    year: i64,
    month: i64,
    id: String,
    kind: String,
    version: i64,
    reset_version: i64,
    content: Value,
) -> Result<i64, String> {
    validate_year_month(year, month)?;
    if id.trim().is_empty() || kind.trim().is_empty() {
        return Err(err(422, "Revisa los datos introducidos."));
    }
    let text = content_string(&content)?;
    let conn = open_conn(&app)?;
    let (_bv, board_reset, _c, deleted_at) = match board_row(&conn, &owner, year, month)? {
        Some(v) => v,
        None => return Err(err(404, "Este contenido ya no está disponible.")),
    };
    if deleted_at.is_some() {
        return Err(err(404, "Este contenido ya no está disponible."));
    }
    if board_reset != reset_version {
        return Err(err(409, "El contenido cambió en otra sesión."));
    }

    if version == 0 {
        let changed = conn
            .execute(
                "INSERT INTO items(id, owner, year, month, kind, version, content) \
                 VALUES (?1, ?2, ?3, ?4, ?5, 1, ?6) ON CONFLICT(id) DO NOTHING",
                params![id, owner, year, month, kind, text],
            )
            .map_err(|_| err(500, "No se pudo guardar el elemento."))?;
        if changed == 0 {
            return Err(err(
                409,
                "Ya existe un elemento con ese identificador.",
            ));
        }
        Ok(1)
    } else {
        let changed = conn
            .execute(
                "UPDATE items SET kind = ?1, content = ?2, version = version + 1 \
                 WHERE id = ?3 AND owner = ?4 AND version = ?5 AND deleted_at IS NULL",
                params![kind, text, id, owner, version],
            )
            .map_err(|_| err(500, "No se pudo guardar el elemento."))?;
        if changed == 0 {
            return Err(err(409, "El contenido cambió en otra sesión."));
        }
        Ok(version + 1)
    }
}

#[tauri::command]
pub fn vala_delete_item(app: AppHandle, owner: String, id: String) -> Result<bool, String> {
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
    let (item_deleted, board_deleted) = match row {
        Ok(v) => v,
        Err(rusqlite::Error::QueryReturnedNoRows) => {
            return Err(err(404, "Este contenido ya no está disponible."))
        }
        Err(_) => return Err(err(500, "No se pudo eliminar el elemento.")),
    };
    if item_deleted.is_some() || board_deleted.is_some() {
        return Err(err(404, "Este contenido ya no está disponible."));
    }
    conn.execute(
        "UPDATE items SET deleted_at = ?1, version = version + 1 \
         WHERE id = ?2 AND owner = ?3 AND deleted_at IS NULL",
        params![now_iso(), id, owner],
    )
    .map_err(|_| err(500, "No se pudo eliminar el elemento."))?;
    Ok(true)
}

#[tauri::command]
pub fn vala_delete_board(
    app: AppHandle,
    owner: String,
    year: i64,
    month: i64,
) -> Result<bool, String> {
    validate_year_month(year, month)?;
    let conn = open_conn(&app)?;
    let changed = conn
        .execute(
            "UPDATE boards SET deleted_at = ?1 \
             WHERE owner = ?2 AND year = ?3 AND month = ?4 AND deleted_at IS NULL",
            params![now_iso(), owner, year, month],
        )
        .map_err(|_| err(500, "No se pudo eliminar el tablero."))?;
    if changed == 0 {
        return Err(err(404, "Este contenido ya no está disponible."));
    }
    Ok(true)
}

#[tauri::command]
pub fn vala_clear_board(
    app: AppHandle,
    owner: String,
    year: i64,
    month: i64,
    version: i64,
) -> Result<bool, String> {
    validate_year_month(year, month)?;
    let mut conn = open_conn(&app)?;
    let tx = conn
        .transaction()
        .map_err(|_| err(500, "No se pudo vaciar el tablero."))?;
    let current: Option<i64> = tx
        .query_row(
            "SELECT version FROM boards WHERE owner = ?1 AND year = ?2 AND month = ?3 AND deleted_at IS NULL",
            params![owner, year, month],
            |r| r.get(0),
        )
        .ok();
    let current = match current {
        Some(v) => v,
        None => return Err(err(404, "Este contenido ya no está disponible.")),
    };
    if current != version {
        return Err(err(409, "El contenido cambió en otra sesión."));
    }
    tx.execute(
        "UPDATE boards SET content = '{}', version = version + 1, reset_version = reset_version + 1 \
         WHERE owner = ?1 AND year = ?2 AND month = ?3",
        params![owner, year, month],
    )
    .map_err(|_| err(500, "No se pudo vaciar el tablero."))?;
    // Borra TODOS los items del mes, activos y en papelera.
    tx.execute(
        "DELETE FROM items WHERE owner = ?1 AND year = ?2 AND month = ?3",
        params![owner, year, month],
    )
    .map_err(|_| err(500, "No se pudo vaciar el tablero."))?;
    tx.commit()
        .map_err(|_| err(500, "No se pudo vaciar el tablero."))?;
    Ok(true)
}

/// Genera un id nuevo si `id` ya existe en la base (usado por la importación).
pub fn fresh_item_id(conn: &rusqlite::Connection, id: &str) -> String {
    let exists: i64 = conn
        .query_row(
            "SELECT COUNT(*) FROM items WHERE id = ?1",
            params![id],
            |r| r.get(0),
        )
        .unwrap_or(0);
    if exists == 0 {
        id.to_string()
    } else {
        Uuid::new_v4().to_string()
    }
}
