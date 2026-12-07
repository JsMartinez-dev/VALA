//! Borradores de edición (tabla `drafts`).

use rusqlite::params;
use serde_json::Value;
use tauri::AppHandle;

use crate::vala_db::*;

fn draft_to_json(
    key: &str,
    user: &str,
    path: &str,
    kind: &Option<String>,
    field: &Option<String>,
    original: &Option<String>,
    reset_version: i64,
    version: i64,
    content: &Value,
    token: &str,
) -> Value {
    serde_json::json!({
        "key": key,
        "user": user,
        "path": path,
        "kind": kind,
        "field": field,
        "original": original,
        "resetVersion": reset_version,
        "version": version,
        "content": content,
        "token": token,
    })
}

#[tauri::command]
pub fn vala_draft_get(app: AppHandle, key: String) -> Result<Option<Value>, String> {
    let conn = open_conn(&app)?;
    let row = conn.query_row(
        "SELECT key, user, path, kind, field, original, reset_version, version, content, token \
         FROM drafts WHERE key = ?1",
        params![key],
        |r| {
            Ok((
                r.get::<_, String>(0)?,
                r.get::<_, String>(1)?,
                r.get::<_, String>(2)?,
                r.get::<_, Option<String>>(3)?,
                r.get::<_, Option<String>>(4)?,
                r.get::<_, Option<String>>(5)?,
                r.get::<_, i64>(6)?,
                r.get::<_, i64>(7)?,
                r.get::<_, String>(8)?,
                r.get::<_, String>(9)?,
            ))
        },
    );
    match row {
        Ok((key, user, path, kind, field, original, reset_version, version, content, token)) => {
            Ok(Some(draft_to_json(
                &key,
                &user,
                &path,
                &kind,
                &field,
                &original,
                reset_version,
                version,
                &parse_content(&content),
                &token,
            )))
        }
        Err(rusqlite::Error::QueryReturnedNoRows) => Ok(None),
        Err(_) => Err(err(500, "No se pudo leer el borrador.")),
    }
}

#[tauri::command]
pub fn vala_draft_put(app: AppHandle, draft: Value) -> Result<bool, String> {
    let key = draft
        .get("key")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_string();
    let user = draft
        .get("user")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_string();
    let path = draft
        .get("path")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_string();
    if key.is_empty() || user.is_empty() || path.is_empty() {
        return Err(err(422, "El borrador necesita clave, usuario y ruta."));
    }
    let kind = draft
        .get("kind")
        .and_then(|v| v.as_str())
        .map(|s| s.to_string());
    let field = draft
        .get("field")
        .and_then(|v| v.as_str())
        .map(|s| s.to_string());
    let original = draft
        .get("original")
        .and_then(|v| v.as_str())
        .map(|s| s.to_string());
    let reset_version = draft
        .get("resetVersion")
        .and_then(|v| v.as_i64())
        .unwrap_or(0);
    let version = draft.get("version").and_then(|v| v.as_i64()).unwrap_or(0);
    let content = draft.get("content").cloned().unwrap_or(Value::Null);
    let content_text = content_string(&content)?;
    let token = draft
        .get("token")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_string();

    let conn = open_conn(&app)?;
    conn.execute(
        "INSERT INTO drafts(key, user, path, kind, field, original, reset_version, version, content, token, updated_at) \
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11) \
         ON CONFLICT(key) DO UPDATE SET user = excluded.user, path = excluded.path, \
         kind = excluded.kind, field = excluded.field, original = excluded.original, \
         reset_version = excluded.reset_version, version = excluded.version, \
         content = excluded.content, token = excluded.token, updated_at = excluded.updated_at",
        params![key, user, path, kind, field, original, reset_version, version, content_text, token, now_iso()],
    )
    .map_err(|_| err(500, "No se pudo guardar el borrador."))?;
    Ok(true)
}

#[tauri::command]
pub fn vala_draft_delete(app: AppHandle, key: String) -> Result<bool, String> {
    let conn = open_conn(&app)?;
    let changed = conn
        .execute("DELETE FROM drafts WHERE key = ?1", params![key])
        .map_err(|_| err(500, "No se pudo eliminar el borrador."))?;
    Ok(changed > 0)
}

#[tauri::command]
pub fn vala_draft_list(app: AppHandle, user: String) -> Result<Vec<Value>, String> {
    let conn = open_conn(&app)?;
    let mut stmt = conn
        .prepare(
            "SELECT key, user, path, kind, field, original, reset_version, version, content, token \
             FROM drafts WHERE user = ?1 ORDER BY updated_at DESC",
        )
        .map_err(|_| err(500, "No se pudieron leer los borradores."))?;
    let rows = stmt
        .query_map(params![user], |r| {
            Ok((
                r.get::<_, String>(0)?,
                r.get::<_, String>(1)?,
                r.get::<_, String>(2)?,
                r.get::<_, Option<String>>(3)?,
                r.get::<_, Option<String>>(4)?,
                r.get::<_, Option<String>>(5)?,
                r.get::<_, i64>(6)?,
                r.get::<_, i64>(7)?,
                r.get::<_, String>(8)?,
                r.get::<_, String>(9)?,
            ))
        })
        .map_err(|_| err(500, "No se pudieron leer los borradores."))?;
    let mut out = Vec::new();
    for row in rows {
        if let Ok((key, user, path, kind, field, original, reset_version, version, content, token)) =
            row
        {
            out.push(draft_to_json(
                &key,
                &user,
                &path,
                &kind,
                &field,
                &original,
                reset_version,
                version,
                &parse_content(&content),
                &token,
            ));
        }
    }
    Ok(out)
}
