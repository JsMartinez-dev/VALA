//! Autenticación local: registro (solo si no hay cuentas), login con bloqueo,
//! recuperación con código de un solo uso y cambio de contraseña.
//!
//! Contraseñas con Argon2id (parámetros por defecto de la crate argon2 0.5:
//! m=19456 KiB, t=2, p=1), sal aleatoria por cuenta. El código de
//! recuperación es UUID+UUID (72 caracteres); solo se guarda su SHA-256.

use argon2::password_hash::{rand_core::OsRng, SaltString};
use argon2::{Argon2, PasswordHash, PasswordHasher, PasswordVerifier};
use chrono::{Duration, Utc};
use rusqlite::params;
use serde::Serialize;
use serde_json::json;
use tauri::AppHandle;
use uuid::Uuid;

use crate::vala_db::*;

const MAX_LOGIN_ATTEMPTS: i64 = 5;
const LOCK_MINUTES: i64 = 10;

#[derive(Serialize)]
pub struct RegisterResponse {
    pub id: String,
    pub recovery: String,
}

#[derive(Serialize)]
pub struct LoginResponse {
    pub id: String,
}

#[derive(Serialize)]
pub struct RecoverResponse {
    pub recovery: String,
}

#[derive(Serialize)]
pub struct MeResponse {
    pub id: String,
}

fn hash_password(password: &str) -> Result<String, String> {
    let salt = SaltString::generate(&mut OsRng);
    Argon2::default()
        .hash_password(password.as_bytes(), &salt)
        .map(|h| h.to_string())
        .map_err(|_| err(500, "No se pudo guardar la contraseña. Inténtalo de nuevo."))
}

fn verify_password(password: &str, hash: &str) -> bool {
    let parsed = match PasswordHash::new(hash) {
        Ok(p) => p,
        Err(_) => return false,
    };
    Argon2::default()
        .verify_password(password.as_bytes(), &parsed)
        .is_ok()
}

fn new_recovery_code() -> String {
    format!("{}{}", Uuid::new_v4(), Uuid::new_v4())
}

fn validate_password(password: &str) -> Result<(), String> {
    let len = password.chars().count();
    if !(10..=72).contains(&len) {
        return Err(err(
            422,
            "La contraseña debe tener entre 10 y 72 caracteres.",
        ));
    }
    Ok(())
}

fn attempts_key(email: &str) -> String {
    format!("login_attempts:{}", email.to_lowercase())
}

fn read_attempts(conn: &rusqlite::Connection, email: &str) -> (i64, Option<String>) {
    let raw = match get_setting(conn, &attempts_key(email)) {
        Some(v) => v,
        None => return (0, None),
    };
    let value: serde_json::Value = serde_json::from_str(&raw).unwrap_or(serde_json::Value::Null);
    let count = value.get("count").and_then(|v| v.as_i64()).unwrap_or(0);
    let locked_until = value
        .get("locked_until")
        .and_then(|v| v.as_str())
        .map(|s| s.to_string());
    (count, locked_until)
}

fn write_attempts(
    conn: &rusqlite::Connection,
    email: &str,
    count: i64,
    locked_until: Option<String>,
) -> Result<(), String> {
    let value = json!({ "count": count, "locked_until": locked_until });
    set_setting(conn, &attempts_key(email), &value.to_string())
}

fn clear_attempts(conn: &rusqlite::Connection, email: &str) -> Result<(), String> {
    delete_setting(conn, &attempts_key(email))
}

fn check_locked(conn: &rusqlite::Connection, email: &str) -> Result<(), String> {
    let (_count, locked_until) = read_attempts(conn, email);
    if let Some(until) = locked_until {
        if let Ok(until_dt) = chrono::DateTime::parse_from_rfc3339(&until) {
            if until_dt.with_timezone(&Utc) > Utc::now() {
                return Err(err(
                    429,
                    "Demasiados intentos. Vuelve en diez minutos.",
                ));
            }
        }
    }
    Ok(())
}

/// Registra un intento fallido; al quinto, bloquea 10 minutos (429).
fn record_failed_attempt(conn: &rusqlite::Connection, email: &str) -> Result<bool, String> {
    let (count, _) = read_attempts(conn, email);
    let count = count + 1;
    if count >= MAX_LOGIN_ATTEMPTS {
        let until = (Utc::now() + Duration::minutes(LOCK_MINUTES)).to_rfc3339();
        write_attempts(conn, email, count, Some(until))?;
        return Ok(true);
    }
    write_attempts(conn, email, count, None)?;
    Ok(false)
}

#[tauri::command]
pub fn vala_register(
    app: AppHandle,
    name: String,
    email: String,
    password: String,
) -> Result<RegisterResponse, String> {
    let name = name.trim().to_string();
    let email = email.trim().to_lowercase();
    if name.is_empty() || name.chars().count() > 100 {
        return Err(err(422, "El nombre debe tener entre 1 y 100 caracteres."));
    }
    if !email.contains('@') || email.len() < 3 || email.len() > 254 {
        return Err(err(422, "Revisa el correo electrónico introducido."));
    }
    validate_password(&password)?;

    let conn = open_conn(&app)?;
    let count: i64 = conn
        .query_row("SELECT COUNT(*) FROM accounts", [], |r| r.get(0))
        .map_err(|_| err(500, "No se pudo comprobar las cuentas existentes."))?;
    if count > 0 {
        return Err(err(
            409,
            "Ya existe una cuenta en este dispositivo.",
        ));
    }

    let password_hash = hash_password(&password)?;
    let recovery = new_recovery_code();
    let recovery_hash = sha256_hex(recovery.as_bytes());
    let id = Uuid::new_v4().to_string();
    conn.execute(
        "INSERT INTO accounts(id, name, email, password_hash, recovery_hash, epoch) \
         VALUES (?1, ?2, ?3, ?4, ?5, 0)",
        params![id, name, email, password_hash, recovery_hash],
    )
    .map_err(|_| err(409, "Ya existe una cuenta con ese correo electrónico."))?;
    set_setting(&conn, "session_owner", &id)?;
    Ok(RegisterResponse { id, recovery })
}

#[tauri::command]
pub fn vala_login(app: AppHandle, email: String, password: String) -> Result<LoginResponse, String> {
    let email = email.trim().to_lowercase();
    let conn = open_conn(&app)?;
    check_locked(&conn, &email)?;

    let row = conn.query_row(
        "SELECT id, password_hash FROM accounts WHERE email = ?1",
        params![email],
        |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)),
    );
    let (id, password_hash) = match row {
        Ok(v) => v,
        Err(_) => {
            // Correo inexistente: se cuenta igual, sin revelar si existe.
            let locked = record_failed_attempt(&conn, &email)?;
            if locked {
                return Err(err(429, "Demasiados intentos. Vuelve en diez minutos."));
            }
            return Err(err(401, "Correo o contraseña incorrectos."));
        }
    };
    if !verify_password(&password, &password_hash) {
        let locked = record_failed_attempt(&conn, &email)?;
        if locked {
            return Err(err(429, "Demasiados intentos. Vuelve en diez minutos."));
        }
        return Err(err(401, "Correo o contraseña incorrectos."));
    }
    clear_attempts(&conn, &email)?;
    set_setting(&conn, "session_owner", &id)?;
    Ok(LoginResponse { id })
}

#[tauri::command]
pub fn vala_recover(
    app: AppHandle,
    email: String,
    password: String,
    code: String,
) -> Result<RecoverResponse, String> {
    let email = email.trim().to_lowercase();
    validate_password(&password)?;
    let conn = open_conn(&app)?;
    check_locked(&conn, &email)?;

    let row = conn.query_row(
        "SELECT id, recovery_hash FROM accounts WHERE email = ?1",
        params![email],
        |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)),
    );
    let (id, stored_hash) = match row {
        Ok(v) => v,
        Err(_) => {
            let locked = record_failed_attempt(&conn, &email)?;
            if locked {
                return Err(err(429, "Demasiados intentos. Vuelve en diez minutos."));
            }
            return Err(err(401, "El código de recuperación no es válido."));
        }
    };
    if !ct_eq(&sha256_hex(code.trim().as_bytes()), &stored_hash) {
        let locked = record_failed_attempt(&conn, &email)?;
        if locked {
            return Err(err(429, "Demasiados intentos. Vuelve en diez minutos."));
        }
        return Err(err(401, "El código de recuperación no es válido."));
    }

    // Código válido: un solo uso. Se rota por uno nuevo y se devuelve el nuevo.
    let password_hash = hash_password(&password)?;
    let new_recovery = new_recovery_code();
    let new_hash = sha256_hex(new_recovery.as_bytes());
    conn.execute(
        "UPDATE accounts SET password_hash = ?1, recovery_hash = ?2, epoch = epoch + 1 WHERE id = ?3",
        params![password_hash, new_hash, id],
    )
    .map_err(|_| err(500, "No se pudo restablecer la contraseña."))?;
    clear_attempts(&conn, &email)?;
    set_setting(&conn, "session_owner", &id)?;
    Ok(RecoverResponse {
        recovery: new_recovery,
    })
}

#[tauri::command]
pub fn vala_change_password(
    app: AppHandle,
    owner: String,
    current_password: String,
    new_password: String,
) -> Result<bool, String> {
    validate_password(&new_password)?;
    let conn = open_conn(&app)?;
    let session = session_owner(&conn);
    if session.as_deref() != Some(owner.as_str()) {
        return Err(err(401, "Inicia sesión para continuar."));
    }
    let row = conn.query_row(
        "SELECT password_hash FROM accounts WHERE id = ?1",
        params![owner],
        |r| r.get::<_, String>(0),
    );
    let stored = match row {
        Ok(v) => v,
        Err(_) => return Err(err(404, "Este contenido ya no está disponible.")),
    };
    if !verify_password(&current_password, &stored) {
        return Err(err(401, "La contraseña actual no es correcta."));
    }
    let new_hash = hash_password(&new_password)?;
    // El código de recuperación se conserva: el usuario sigue conociendo
    // su llave. Solo se invalida (rota) cuando se usa en vala_recover.
    // Rotarlo aquí dejaría al usuario sin ningún código válido conocido.
    conn.execute(
        "UPDATE accounts SET password_hash = ?1, epoch = epoch + 1 WHERE id = ?2",
        params![new_hash, owner],
    )
    .map_err(|_| err(500, "No se pudo cambiar la contraseña."))?;
    Ok(true)
}

#[tauri::command]
pub fn vala_me(app: AppHandle) -> Result<Option<MeResponse>, String> {
    let conn = open_conn(&app)?;
    match session_owner(&conn) {
        Some(id) => {
            let exists: i64 = conn
                .query_row(
                    "SELECT COUNT(*) FROM accounts WHERE id = ?1",
                    params![id],
                    |r| r.get(0),
                )
                .unwrap_or(0);
            if exists > 0 {
                Ok(Some(MeResponse { id }))
            } else {
                Ok(None)
            }
        }
        None => Ok(None),
    }
}

#[tauri::command]
pub fn vala_logout(app: AppHandle) -> Result<bool, String> {
    let conn = open_conn(&app)?;
    delete_setting(&conn, "session_owner")?;
    Ok(true)
}
