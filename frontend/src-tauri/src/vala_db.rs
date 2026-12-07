//! VALA Desktop offline: conexión SQLite, migraciones y utilidades comunes.
//!
//! Base de datos en `app_local_data_dir()/vala.db`, WAL, `foreign_keys=ON`.
//! Migraciones versionadas en `schema_migrations(version INTEGER PRIMARY KEY)`.
//! Ningún comando expone SQL genérico ni rutas arbitrarias.

use chrono::{SecondsFormat, Utc};
use rusqlite::{params, Connection};
use serde_json::Value;
use sha2::{Digest, Sha256};
use std::fs;
use std::path::PathBuf;
use tauri::AppHandle;
use tauri::Manager;

pub const MAX_CONTENT_CHARS: usize = 1_000_000;
pub const TRASH_RETENTION_DAYS: i64 = 7;

/// Error con formato "NNN mensaje comprensible en español".
pub fn err(code: u16, msg: &str) -> String {
    format!("{} {}", code, msg)
}

pub fn now_iso() -> String {
    Utc::now().to_rfc3339_opts(SecondsFormat::Millis, true)
}

pub fn days_ago_iso(days: i64) -> String {
    (Utc::now() - chrono::Duration::days(days)).to_rfc3339_opts(SecondsFormat::Millis, true)
}

pub fn sha256_hex(data: &[u8]) -> String {
    let digest = Sha256::digest(data);
    digest.iter().map(|b| format!("{:02x}", b)).collect()
}

/// Comparación de hashes en tiempo (casi) constante: no hay cortocircuito.
pub fn ct_eq(a: &str, b: &str) -> bool {
    let ab = a.as_bytes();
    let bb = b.as_bytes();
    if ab.len() != bb.len() {
        return false;
    }
    let mut diff: u8 = 0;
    for i in 0..ab.len() {
        diff |= ab[i] ^ bb[i];
    }
    diff == 0
}

pub fn data_dir(app: &AppHandle) -> Result<PathBuf, String> {
    app.path()
        .app_local_data_dir()
        .map_err(|_| err(500, "No se pudo localizar la carpeta de datos de la aplicación."))
}

/// Abre la conexión (crea la carpeta si falta), aplica PRAGMAs y migraciones.
pub fn open_conn(app: &AppHandle) -> Result<Connection, String> {
    let dir = data_dir(app)?;
    fs::create_dir_all(&dir).map_err(|_| err(500, "No se pudo crear la carpeta de datos."))?;
    fs::create_dir_all(dir.join("media"))
        .map_err(|_| err(500, "No se pudo crear la carpeta de medios."))?;
    fs::create_dir_all(dir.join("thumbs"))
        .map_err(|_| err(500, "No se pudo crear la carpeta de miniaturas."))?;
    let path = dir.join("vala.db");
    let conn = Connection::open(&path)
        .map_err(|_| err(500, "No se pudo abrir la base de datos local."))?;
    conn.execute_batch(
        "PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON; PRAGMA busy_timeout=5000;",
    )
    .map_err(|_| err(500, "No se pudo configurar la base de datos local."))?;
    ensure_schema(&conn, &path)?;
    Ok(conn)
}

pub fn schema_version(conn: &Connection) -> i64 {
    conn.query_row(
        "SELECT COALESCE(MAX(version), 0) FROM schema_migrations",
        [],
        |r| r.get(0),
    )
    .unwrap_or(0)
}

pub fn get_setting(conn: &Connection, key: &str) -> Option<String> {
    conn.query_row(
        "SELECT value FROM settings WHERE key = ?1",
        params![key],
        |r| r.get(0),
    )
    .ok()
}

pub fn set_setting(conn: &Connection, key: &str, value: &str) -> Result<(), String> {
    conn.execute(
        "INSERT INTO settings(key, value) VALUES (?1, ?2) \
         ON CONFLICT(key) DO UPDATE SET value = excluded.value",
        params![key, value],
    )
    .map_err(|_| err(500, "No se pudo guardar el ajuste."))?;
    Ok(())
}

pub fn delete_setting(conn: &Connection, key: &str) -> Result<(), String> {
    conn.execute("DELETE FROM settings WHERE key = ?1", params![key])
        .map_err(|_| err(500, "No se pudo guardar el ajuste."))?;
    Ok(())
}

fn has_table(conn: &Connection, table: &str) -> bool {
    conn.query_row(
        "SELECT COUNT(*) FROM sqlite_master WHERE type='table' AND name=?1",
        params![table],
        |r| r.get::<_, i64>(0),
    )
    .unwrap_or(0)
        > 0
}

fn table_columns(conn: &Connection, table: &str) -> Vec<String> {
    let mut stmt = match conn.prepare(&format!("PRAGMA table_info({})", table)) {
        Ok(s) => s,
        Err(_) => return Vec::new(),
    };
    let rows = stmt.query_map([], |r| r.get::<_, String>(1));
    match rows {
        Ok(mapped) => mapped.filter_map(|r| r.ok()).collect(),
        Err(_) => Vec::new(),
    }
}

fn has_column(conn: &Connection, table: &str, column: &str) -> bool {
    table_columns(conn, table).iter().any(|c| c == column)
}

/// Devuelve la expresión SQL para una columna que puede no existir en el
/// esquema viejo (columna real o literal por defecto).
fn col_or(columns: &[String], name: &str, default_sql: &str) -> String {
    if columns.iter().any(|c| c == name) {
        name.to_string()
    } else {
        default_sql.to_string()
    }
}

fn ensure_schema(conn: &Connection, path: &PathBuf) -> Result<(), String> {
    conn.execute_batch(
        "CREATE TABLE IF NOT EXISTS schema_migrations(version INTEGER PRIMARY KEY);",
    )
    .map_err(|_| err(500, "No se pudo preparar la base de datos."))?;

    let legacy = (has_table(conn, "years") && !has_column(conn, "years", "owner"))
        || (has_table(conn, "boards") && !has_column(conn, "boards", "owner"))
        || (has_table(conn, "items") && !has_column(conn, "items", "owner"))
        || has_table(conn, "trash");
    if legacy {
        migrate_legacy(conn, path)?;
    }

    let version = schema_version(conn);
    if version < 1 {
        migrate_v1(conn)?;
    }
    if schema_version(conn) < 2 {
        migrate_v2(conn)?;
    }
    if schema_version(conn) < 3 {
        migrate_v3(conn)?;
    }
    Ok(())
}

/// Migración del esquema viejo (tablas sin `owner`, tabla `trash` separada).
/// Crea las tablas nuevas, copia los datos con `owner` = primera cuenta
/// (o "" si no hay ninguna), mueve las filas de `trash` a `deleted_at` en
/// boards/items y borra la tabla `trash`. Todo en una transacción, con
/// copia de seguridad previa del archivo `vala.db`.
fn migrate_legacy(conn: &Connection, path: &PathBuf) -> Result<(), String> {
    // Copia de seguridad previa (checkpoint WAL primero para una copia limpia).
    if path.exists() {
        let _ = conn.execute_batch("PRAGMA wal_checkpoint(TRUNCATE);");
        let stamp = Utc::now().format("%Y%m%d-%H%M%S").to_string();
        let backup = path.with_file_name(format!("vala.db.pre-migracion-{}", stamp));
        fs::copy(path, &backup)
            .map_err(|_| err(500, "No se pudo hacer la copia de seguridad previa a la migración."))?;
    }

    let owner: String = if has_table(conn, "accounts") {
        conn.query_row(
            "SELECT email FROM accounts ORDER BY created_at ASC LIMIT 1",
            [],
            |r| r.get(0),
        )
        .unwrap_or_default()
    } else {
        String::new()
    };

    // La conexión de rusqlite necesita &mut para transacciones: se usa
    // execute_batch con BEGIN/COMMIT explícitos porque `conn` es &Connection.
    conn.execute_batch("BEGIN IMMEDIATE;").map_err(|_| {
        err(
            500,
            "No se pudo iniciar la migración de la base de datos anterior.",
        )
    })?;
    let result = (|| -> Result<(), String> {
        // years
        if has_table(conn, "years") && !has_column(conn, "years", "owner") {
            conn.execute_batch(
                "CREATE TABLE years_new(owner TEXT NOT NULL, year INTEGER NOT NULL, PRIMARY KEY(owner, year));",
            )
            .map_err(|_| err(500, "No se pudo migrar la tabla de años."))?;
            conn.execute(
                "INSERT OR IGNORE INTO years_new(owner, year) SELECT ?1, year FROM years",
                params![owner],
            )
            .map_err(|_| err(500, "No se pudo migrar la tabla de años."))?;
            conn.execute_batch("DROP TABLE years; ALTER TABLE years_new RENAME TO years;")
                .map_err(|_| err(500, "No se pudo migrar la tabla de años."))?;
        }
        // boards
        if has_table(conn, "boards") && !has_column(conn, "boards", "owner") {
            let cols = table_columns(conn, "boards");
            let version = col_or(&cols, "version", "0");
            let reset_version = col_or(&cols, "reset_version", "0");
            let content = col_or(&cols, "content", "'{}'");
            let deleted_at = col_or(&cols, "deleted_at", "NULL");
            conn.execute_batch(
                "CREATE TABLE boards_new(owner TEXT NOT NULL, year INTEGER NOT NULL, month INTEGER NOT NULL, version INTEGER NOT NULL DEFAULT 0, reset_version INTEGER NOT NULL DEFAULT 0, content TEXT NOT NULL DEFAULT '{}', deleted_at TEXT, PRIMARY KEY(owner, year, month));",
            )
            .map_err(|_| err(500, "No se pudo migrar la tabla de tableros."))?;
            let sql = format!(
                "INSERT OR IGNORE INTO boards_new(owner, year, month, version, reset_version, content, deleted_at) \
                 SELECT ?1, year, month, {}, {}, {}, {} FROM boards",
                version, reset_version, content, deleted_at
            );
            conn.execute(&sql, params![owner])
                .map_err(|_| err(500, "No se pudo migrar la tabla de tableros."))?;
            conn.execute_batch("DROP TABLE boards; ALTER TABLE boards_new RENAME TO boards;")
                .map_err(|_| err(500, "No se pudo migrar la tabla de tableros."))?;
        }
        // items
        if has_table(conn, "items") && !has_column(conn, "items", "owner") {
            let cols = table_columns(conn, "items");
            let kind = col_or(&cols, "kind", "'entry'");
            let version = col_or(&cols, "version", "0");
            let created_at = col_or(&cols, "created_at", "CURRENT_TIMESTAMP");
            let deleted_at = col_or(&cols, "deleted_at", "NULL");
            conn.execute_batch(
                "CREATE TABLE items_new(id TEXT PRIMARY KEY, owner TEXT NOT NULL, year INTEGER NOT NULL, month INTEGER NOT NULL, kind TEXT NOT NULL, version INTEGER NOT NULL DEFAULT 0, content TEXT NOT NULL, created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP, deleted_at TEXT, FOREIGN KEY(owner, year, month) REFERENCES boards(owner, year, month) ON DELETE CASCADE);",
            )
            .map_err(|_| err(500, "No se pudo migrar la tabla de elementos."))?;
            let sql = format!(
                "INSERT OR IGNORE INTO items_new(id, owner, year, month, kind, version, content, created_at, deleted_at) \
                 SELECT id, ?1, year, month, {}, {}, content, {}, {} FROM items",
                kind, version, created_at, deleted_at
            );
            conn.execute(&sql, params![owner])
                .map_err(|_| err(500, "No se pudo migrar la tabla de elementos."))?;
            conn.execute_batch("DROP TABLE items; ALTER TABLE items_new RENAME TO items;")
                .map_err(|_| err(500, "No se pudo migrar la tabla de elementos."))?;
        }
        // trash -> deleted_at en boards/items
        if has_table(conn, "trash") {
            let mut stmt = conn
                .prepare("SELECT id, year, month, kind, deleted_at FROM trash")
                .map_err(|_| err(500, "No se pudo migrar la papelera anterior."))?;
            let rows = stmt
                .query_map([], |r| {
                    Ok((
                        r.get::<_, Option<String>>(0)?,
                        r.get::<_, i64>(1)?,
                        r.get::<_, i64>(2)?,
                        r.get::<_, String>(3)?,
                        r.get::<_, Option<String>>(4)?,
                    ))
                })
                .map_err(|_| err(500, "No se pudo migrar la papelera anterior."))?;
            let mut trash_rows: Vec<(Option<String>, i64, i64, String, Option<String>)> =
                Vec::new();
            for row in rows {
                if let Ok(row) = row {
                    trash_rows.push(row);
                }
            }
            drop(stmt);
            for (id, year, month, kind, deleted_at) in trash_rows {
                let deleted_at = deleted_at.unwrap_or_else(now_iso);
                if kind == "board" {
                    let _ = conn.execute(
                        "UPDATE boards SET deleted_at = ?1 WHERE owner = ?2 AND year = ?3 AND month = ?4 AND deleted_at IS NULL",
                        params![deleted_at, owner, year, month],
                    );
                } else if let Some(id) = id {
                    let _ = conn.execute(
                        "UPDATE items SET deleted_at = ?1 WHERE id = ?2 AND owner = ?3 AND deleted_at IS NULL",
                        params![deleted_at, id, owner],
                    );
                }
            }
            conn.execute_batch("DROP TABLE trash;")
                .map_err(|_| err(500, "No se pudo migrar la papelera anterior."))?;
        }
        Ok(())
    })();
    match result {
        Ok(()) => {
            conn.execute_batch("COMMIT;").map_err(|_| {
                err(500, "No se pudo completar la migración de la base de datos.")
            })?;
            Ok(())
        }
        Err(e) => {
            let _ = conn.execute_batch("ROLLBACK;");
            Err(e)
        }
    }
}

fn migrate_v1(conn: &Connection) -> Result<(), String> {
    conn.execute_batch(
        "BEGIN IMMEDIATE;
        CREATE TABLE IF NOT EXISTS accounts(
            id TEXT PRIMARY KEY,
            name TEXT NOT NULL DEFAULT '',
            email TEXT UNIQUE NOT NULL,
            password_hash TEXT NOT NULL,
            recovery_hash TEXT NOT NULL DEFAULT '',
            epoch INTEGER NOT NULL DEFAULT 0,
            created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
        );
        CREATE TABLE IF NOT EXISTS years(
            owner TEXT NOT NULL, year INTEGER NOT NULL, PRIMARY KEY(owner, year)
        );
        CREATE TABLE IF NOT EXISTS boards(
            owner TEXT NOT NULL, year INTEGER NOT NULL, month INTEGER NOT NULL,
            version INTEGER NOT NULL DEFAULT 0, reset_version INTEGER NOT NULL DEFAULT 0,
            content TEXT NOT NULL DEFAULT '{}', deleted_at TEXT,
            PRIMARY KEY(owner, year, month)
        );
        CREATE TABLE IF NOT EXISTS items(
            id TEXT PRIMARY KEY, owner TEXT NOT NULL, year INTEGER NOT NULL, month INTEGER NOT NULL,
            kind TEXT NOT NULL, version INTEGER NOT NULL DEFAULT 0, content TEXT NOT NULL,
            created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP, deleted_at TEXT,
            FOREIGN KEY(owner, year, month) REFERENCES boards(owner, year, month) ON DELETE CASCADE
        );
        CREATE TABLE IF NOT EXISTS settings(key TEXT PRIMARY KEY, value TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS drafts(
            key TEXT PRIMARY KEY, user TEXT NOT NULL, path TEXT NOT NULL, kind TEXT, field TEXT,
            original TEXT, reset_version INTEGER NOT NULL DEFAULT 0, version INTEGER NOT NULL DEFAULT 0,
            content TEXT NOT NULL, token TEXT NOT NULL,
            updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
        );
        CREATE TABLE IF NOT EXISTS media(
            id TEXT PRIMARY KEY, owner TEXT NOT NULL, relative_path TEXT UNIQUE NOT NULL,
            kind TEXT NOT NULL, mime TEXT NOT NULL DEFAULT '', size_bytes INTEGER NOT NULL DEFAULT 0,
            checksum TEXT NOT NULL DEFAULT '', thumb_path TEXT,
            created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP, refcount INTEGER NOT NULL DEFAULT 0
        );
        INSERT OR IGNORE INTO schema_migrations(version) VALUES (1);
        COMMIT;",
    )
    .map_err(|_| err(500, "No se pudo crear el esquema de la base de datos (v1)."))?;
    Ok(())
}

fn migrate_v2(conn: &Connection) -> Result<(), String> {
    // Columna accounts.name idempotente (por si una v1 antigua no la tenía).
    if has_table(conn, "accounts") && !has_column(conn, "accounts", "name") {
        conn.execute_batch("ALTER TABLE accounts ADD COLUMN name TEXT NOT NULL DEFAULT '';")
            .map_err(|_| err(500, "No se pudo actualizar el esquema (v2)."))?;
    }
    conn.execute_batch(
        "BEGIN IMMEDIATE;
        CREATE INDEX IF NOT EXISTS idx_items_owner_ym ON items(owner, year, month, deleted_at);
        CREATE INDEX IF NOT EXISTS idx_items_owner_deleted ON items(owner, deleted_at);
        CREATE INDEX IF NOT EXISTS idx_boards_owner_year ON boards(owner, year);
        CREATE INDEX IF NOT EXISTS idx_media_owner_path ON media(owner, relative_path);
        CREATE INDEX IF NOT EXISTS idx_drafts_user ON drafts(user);
        CREATE INDEX IF NOT EXISTS idx_accounts_email ON accounts(email);
        INSERT OR IGNORE INTO schema_migrations(version) VALUES (2);
        COMMIT;",
    )
    .map_err(|_| err(500, "No se pudo actualizar el esquema (v2)."))?;
    Ok(())
}

fn migrate_v3(conn: &Connection) -> Result<(), String> {
    if has_table(conn, "media") && !has_column(conn, "media", "refcount") {
        conn.execute_batch(
            "ALTER TABLE media ADD COLUMN refcount INTEGER NOT NULL DEFAULT 0;",
        )
        .map_err(|_| err(500, "No se pudo actualizar el esquema (v3)."))?;
    }
    conn.execute_batch(
        "BEGIN IMMEDIATE;
        INSERT OR IGNORE INTO settings(key, value) VALUES ('trash_retention_days', '7');
        INSERT OR IGNORE INTO settings(key, value) VALUES ('media_max_mib', '25');
        INSERT OR IGNORE INTO schema_migrations(version) VALUES (3);
        COMMIT;",
    )
    .map_err(|_| err(500, "No se pudo actualizar el esquema (v3)."))?;
    Ok(())
}

/// Quita la clave `blocks` del JSON de un tablero (como hace el backend).
pub fn strip_blocks(value: Value) -> Value {
    match value {
        Value::Object(mut map) => {
            map.remove("blocks");
            Value::Object(map)
        }
        other => other,
    }
}

pub fn parse_content(text: &str) -> Value {
    serde_json::from_str(text).unwrap_or(Value::Null)
}

/// Serializa el contenido y comprueba el límite de tamaño.
pub fn content_string(content: &Value) -> Result<String, String> {
    let text = serde_json::to_string(content)
        .map_err(|_| err(422, "Revisa los datos introducidos."))?;
    if text.chars().count() > MAX_CONTENT_CHARS {
        return Err(err(413, "El contenido supera el límite permitido."));
    }
    Ok(text)
}

pub fn session_owner(conn: &Connection) -> Option<String> {
    get_setting(conn, "session_owner")
}
