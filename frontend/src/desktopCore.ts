// VALA Desktop — núcleo local de datos (fallback TS + lógica compartida).
// Opera sobre una interfaz LocalDb mínima para que la misma lógica se
// pueda verificar en Node (node:sqlite) y usar en el navegador con
// @tauri-apps/plugin-sql. El camino preferido en Tauri es el núcleo Rust
// (comandos vala_* con Argon2id); este módulo es el fallback documentado
// y la referencia de comportamiento. La vía web no usa nada de aquí.
//
// Contratos (iguales que el backend web, docs/contrato.md):
// - Board: {version, resetVersion, content, items:[{id,kind,version,content}]}
// - Month (vista anual): {month, content (sin blocks), deleted_at}
// - Trash: {id|null, kind, year, month, content, deleted_at}
// - La papelera es soft-delete (deleted_at) con retención de 7 días.
// - PUT board/item exige version y resetVersion; si no coinciden -> 409.
// - DELETE item/board -> papelera. DELETE /boards/:y/:m/content vacía el
//   mes, borra sus fichas y sube resetVersion (borradores viejos quedan inválidos).

import {
  MIGRATIONS, SCHEMA_VERSION, MAX_MEDIA_BYTES, LOGIN_MAX_ATTEMPTS, LOGIN_LOCK_MS,
  TRASH_RETENTION_DAYS, isUuid, mediaRefsIn, nowIso, randomUuid, sha256Hex,
  type LocalDb,
} from "./desktopStore";

export class LocalError extends Error {
  constructor(public status: number, message: string) {
    super(message);
    this.name = "LocalError";
  }
}
const fail = (status: number, message: string): never => { throw new LocalError(status, message); };
const notFound = (): never => fail(404, "Este contenido ya no está disponible.");
const conflict = (): never => fail(409, "El contenido cambió en otra sesión.");
const unauthorized = (): never => fail(401, "Inicia sesión para continuar.");

export const KINDS = ["entry", "memory", "photo", "track", "favorite", "learning", "goal", "page"] as const;
export type Kind = (typeof KINDS)[number];

function parseContent(raw: unknown): Record<string, unknown> {
  if (typeof raw === "string") {
    try { const v = JSON.parse(raw); return v && typeof v === "object" && !Array.isArray(v) ? v : {}; }
    catch { return {}; }
  }
  return raw && typeof raw === "object" && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
}
function encodeContent(content: unknown): string {
  if (!content || typeof content !== "object" || Array.isArray(content)) fail(422, "Revisa los datos introducidos.");
  const text = JSON.stringify(content);
  if (text.length > 1_000_000) fail(413, "El archivo o la cuota supera el límite.");
  return text;
}
function stripBlocks(content: Record<string, unknown>): Record<string, unknown> {
  const { blocks: _b, ...rest } = content;
  return rest;
}
function requireOwner(owner: string): void {
  if (!owner) unauthorized();
}
async function requireSession(db: LocalDb, owner: string): Promise<void> {
  requireOwner(owner);
  const rows = await db.select<{ value: string }[]>("SELECT value FROM settings WHERE key='session_owner'");
  if (!rows.length || rows[0].value !== owner) unauthorized();
}
async function getSetting(db: LocalDb, key: string): Promise<string | null> {
  const rows = await db.select<{ value: string }[]>("SELECT value FROM settings WHERE key=?", [key]);
  return rows.length ? rows[0].value : null;
}
async function setSetting(db: LocalDb, key: string, value: string): Promise<void> {
  await db.execute("INSERT INTO settings(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value", [key, value]);
}

// ---------------- Migraciones ----------------
async function tableColumns(db: LocalDb, table: string): Promise<string[]> {
  try {
    const rows = await db.select<{ name: string }[]>(`PRAGMA table_info(${table})`);
    return rows.map((r) => r.name);
  } catch { return []; }
}

async function migrateLegacy(db: LocalDb): Promise<boolean> {
  const cols = await tableColumns(db, "boards");
  if (!cols.length || cols.includes("owner")) return false;
  // Esquema inicial (v1 del documento de pendientes): tablas sin owner y
  // tabla trash separada. Se migra sin perder datos, en transacción.
  const accounts = await db.select<{ id: string }[]>("SELECT id FROM accounts LIMIT 1").catch(() => []);
  const owner = accounts[0]?.id ?? "";
  // La tabla accounts vieja no tenía name/recovery_hash/epoch.
  const accCols = await tableColumns(db, "accounts");
  if (accCols.length) {
    if (!accCols.includes("name")) await db.execute("ALTER TABLE accounts ADD COLUMN name TEXT NOT NULL DEFAULT ''");
    if (!accCols.includes("recovery_hash")) await db.execute("ALTER TABLE accounts ADD COLUMN recovery_hash TEXT NOT NULL DEFAULT ''");
    if (!accCols.includes("epoch")) await db.execute("ALTER TABLE accounts ADD COLUMN epoch INTEGER NOT NULL DEFAULT 0");
  }
  const stmts = [
    "ALTER TABLE years RENAME TO years_old",
    "ALTER TABLE boards RENAME TO boards_old",
    "ALTER TABLE items RENAME TO items_old",
    `CREATE TABLE years(owner TEXT NOT NULL, year INTEGER NOT NULL, PRIMARY KEY(owner, year))`,
    `CREATE TABLE boards(owner TEXT NOT NULL, year INTEGER NOT NULL, month INTEGER NOT NULL, version INTEGER NOT NULL DEFAULT 0, reset_version INTEGER NOT NULL DEFAULT 0, content TEXT NOT NULL DEFAULT '{}', deleted_at TEXT, PRIMARY KEY(owner, year, month))`,
    `CREATE TABLE items(id TEXT PRIMARY KEY, owner TEXT NOT NULL, year INTEGER NOT NULL, month INTEGER NOT NULL, kind TEXT NOT NULL, version INTEGER NOT NULL DEFAULT 0, content TEXT NOT NULL, created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP, deleted_at TEXT, FOREIGN KEY(owner, year, month) REFERENCES boards(owner, year, month) ON DELETE CASCADE)`,
    "INSERT INTO years(owner, year) SELECT ?, year FROM years_old",
    "INSERT INTO boards(owner, year, month, version, reset_version, content) SELECT ?, year, month, version, reset_version, content FROM boards_old",
    "INSERT INTO items(id, owner, year, month, kind, version, content, created_at) SELECT id, ?, year, month, kind, version, content, created_at FROM items_old",
    "UPDATE boards SET deleted_at=(SELECT deleted_at FROM trash WHERE trash.year=boards.year AND trash.month=boards.month AND (trash.kind IS NULL OR trash.kind='board')) WHERE EXISTS (SELECT 1 FROM trash WHERE trash.year=boards.year AND trash.month=boards.month AND (trash.kind IS NULL OR trash.kind='board'))",
    "UPDATE items SET deleted_at=(SELECT deleted_at FROM trash WHERE trash.id=items.id) WHERE EXISTS (SELECT 1 FROM trash WHERE trash.id=items.id)",
    "DROP TABLE IF EXISTS trash",
    "DROP TABLE years_old",
    "DROP TABLE boards_old",
    "DROP TABLE items_old",
  ];
  for (const s of stmts) await db.execute(s, s.includes("?") ? [owner] : undefined);
  return true;
}

export async function runMigrations(db: LocalDb): Promise<number> {
  await db.execute("CREATE TABLE IF NOT EXISTS schema_migrations(version INTEGER PRIMARY KEY)");
  const applied = new Set(
    (await db.select<{ version: number }[]>("SELECT version FROM schema_migrations")).map((r) => r.version),
  );
  const legacy = await migrateLegacy(db);
  if (legacy) {
    // Tras copiar los datos al esquema nuevo, se crean las tablas que el
    // esquema viejo no tenía (drafts, media) y los índices; IF NOT EXISTS
    // hace que sea seguro ejecutar las migraciones completas aquí.
    for (const m of MIGRATIONS) {
      for (const stmt of m.sql.split(";").map((s) => s.trim()).filter(Boolean)) {
        await db.execute(stmt);
      }
    }
    await db.execute(`INSERT OR IGNORE INTO schema_migrations VALUES(${SCHEMA_VERSION})`);
    await setSetting(db, "schema_version", String(SCHEMA_VERSION));
    return SCHEMA_VERSION;
  }
  for (const m of MIGRATIONS) {
    if (applied.has(m.version)) continue;
    // Cada migración, en una sola transacción; la versión solo se registra si termina.
    await db.execute("BEGIN");
    try {
      for (const stmt of m.sql.split(";").map((s) => s.trim()).filter(Boolean)) {
        await db.execute(stmt);
      }
      await db.execute("INSERT INTO schema_migrations(version) VALUES(?)", [m.version]);
      await db.execute("COMMIT");
    } catch (e) {
      try { await db.execute("ROLLBACK"); } catch { /* ya en rollback */ }
      throw e;
    }
  }
  await setSetting(db, "schema_version", String(SCHEMA_VERSION));
  return SCHEMA_VERSION;
}

// ---------------- Contraseñas (fallback TS) ----------------
// El núcleo Rust usa Argon2id. Este fallback usa PBKDF2-SHA256 (120k
// iteraciones, sal única) vía WebCrypto — nunca SHA-256 directo para
// contraseñas. Las cuentas viejas con SHA-256(password+id) se verifican
// una vez y se re-hashean a PBKDF2 al iniciar sesión.
function b64encode(bytes: Uint8Array): string {
  let bin = "";
  for (let i = 0; i < bytes.length; i += 0x8000) {
    bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  }
  return btoa(bin);
}
function b64decode(s: string): Uint8Array {
  const bin = atob(s);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}
async function pbkdf2Hash(password: string): Promise<string> {
  const salt = globalThis.crypto.getRandomValues(new Uint8Array(16));
  const key = await globalThis.crypto.subtle.importKey("raw", new TextEncoder().encode(password), "PBKDF2", false, ["deriveBits"]);
  const dk = await globalThis.crypto.subtle.deriveBits(
    { name: "PBKDF2", salt: salt as BufferSource, iterations: 120000, hash: "SHA-256" }, key, 256);
  return `pbkdf2$120000$${b64encode(salt)}$${b64encode(new Uint8Array(dk))}`;
}
async function pbkdf2Verify(password: string, stored: string): Promise<boolean> {
  const parts = stored.split("$");
  if (parts.length !== 4 || parts[0] !== "pbkdf2") return false;
  const iterations = Number(parts[1]);
  if (!Number.isFinite(iterations) || iterations < 1000) return false;
  const salt = b64decode(parts[2]);
  const expected = b64decode(parts[3]);
  const key = await globalThis.crypto.subtle.importKey("raw", new TextEncoder().encode(password), "PBKDF2", false, ["deriveBits"]);
  const dk = new Uint8Array(await globalThis.crypto.subtle.deriveBits(
    { name: "PBKDF2", salt: salt as BufferSource, iterations, hash: "SHA-256" }, key, expected.length * 8));
  let diff = dk.length ^ expected.length;
  for (let i = 0; i < Math.min(dk.length, expected.length); i++) diff |= dk[i] ^ expected[i];
  return diff === 0;
}
async function legacyShaVerify(password: string, id: string, stored: string): Promise<boolean> {
  if (!/^[0-9a-f]{64}$/.test(stored)) return false;
  return (await sha256Hex(password + id)) === stored;
}
async function verifyPassword(password: string, id: string, stored: string): Promise<boolean> {
  if (stored.startsWith("pbkdf2$")) return pbkdf2Verify(password, stored);
  if (stored.startsWith("$argon2")) return false; // hash Rust: solo el núcleo Rust lo verifica
  return legacyShaVerify(password, id, stored);
}
function newRecoveryCode(): string {
  return randomUuid() + randomUuid(); // 72 caracteres, como el backend
}
function validateEmail(email: string): string {
  const v = email.trim().toLowerCase();
  if (!/^[^ \s@]{1,100}@[^ \s@]{1,150}$/.test(v)) fail(422, "Revisa el correo introducido.");
  return v;
}
function validatePassword(password: string, creating: boolean): void {
  if (creating && password.length < 10) fail(422, "La contraseña debe tener al menos 10 caracteres.");
  if (password.length > 72) fail(422, "Revisa los datos introducidos.");
}
function validateName(name: string): string {
  const v = (name ?? "").trim();
  if (!v || [...v].length > 100) fail(422, "Revisa el nombre introducido.");
  return v;
}

// ---------------- Acceso ----------------
export interface AccountRow { id: string; name: string; email: string; password_hash: string; recovery_hash: string; epoch: number; }

export async function registerAccount(db: LocalDb, name: string, email: string, password: string): Promise<{ id: string; recovery: string }> {
  const cleanName = validateName(name ?? "");
  const cleanEmail = validateEmail(email);
  validatePassword(password, true);
  const existing = await db.select<{ id: string }[]>("SELECT id FROM accounts LIMIT 1");
  if (existing.length) fail(409, "Este correo ya tiene una cuenta. Puedes iniciar sesión.");
  const id = randomUuid();
  const recovery = newRecoveryCode();
  const hash = await pbkdf2Hash(password);
  const recoveryHash = await sha256Hex(recovery);
  await db.execute(
    "INSERT INTO accounts(id,name,email,password_hash,recovery_hash,epoch) VALUES(?,?,?,?,?,0)",
    [id, cleanName, cleanEmail, hash, recoveryHash],
  );
  await setSetting(db, "session_owner", id);
  return { id, recovery };
}

export async function loginAccount(db: LocalDb, email: string, password: string): Promise<{ id: string }> {
  const cleanEmail = validateEmail(email);
  const attemptsKey = `login_attempts:${cleanEmail}`;
  const raw = await getSetting(db, attemptsKey);
  const attempts = raw ? JSON.parse(raw) as { count: number; lockedUntil: number } : { count: 0, lockedUntil: 0 };
  if (attempts.lockedUntil > Date.now()) fail(429, "Demasiados intentos. Vuelve en diez minutos.");
  const rows = await db.select<AccountRow[]>("SELECT * FROM accounts WHERE email=?", [cleanEmail]);
  const account = rows[0];
  // Verificar aunque no exista la cuenta, para no revelar si existe.
  const valid = account ? await verifyPassword(password, account.id, account.password_hash) : await pbkdf2Verify(password, await pbkdf2Hash(randomUuid()));
  if (!valid || !account) {
    const count = attempts.count + 1;
    const lockedUntil = count >= LOGIN_MAX_ATTEMPTS ? Date.now() + LOGIN_LOCK_MS : 0;
    await setSetting(db, attemptsKey, JSON.stringify({ count, lockedUntil }));
    fail(401, "Inicia sesión para continuar.");
  }
  await setSetting(db, attemptsKey, JSON.stringify({ count: 0, lockedUntil: 0 }));
  // Migración de hash legacy a PBKDF2 tras un inicio correcto.
  if (!account.password_hash.startsWith("pbkdf2$") && !account.password_hash.startsWith("$argon2")) {
    await db.execute("UPDATE accounts SET password_hash=? WHERE id=?", [await pbkdf2Hash(password), account.id]);
  }
  await setSetting(db, "session_owner", account.id);
  return { id: account.id };
}

export async function recoverAccount(db: LocalDb, email: string, password: string, code: string): Promise<{ recovery: string }> {
  const cleanEmail = validateEmail(email);
  validatePassword(password, true);
  if (!code || code.length !== 72) fail(403, "Revisa el código de acceso.");
  const rows = await db.select<AccountRow[]>("SELECT * FROM accounts WHERE email=?", [cleanEmail]);
  const account = rows[0];
  const digest = await sha256Hex(code);
  if (!account || account.recovery_hash !== digest) fail(403, "Revisa el código de acceso.");
  const next = newRecoveryCode();
  await db.execute("UPDATE accounts SET password_hash=?, recovery_hash=?, epoch=epoch+1 WHERE email=? AND recovery_hash=?",
    [await pbkdf2Hash(password), await sha256Hex(next), cleanEmail, digest]);
  await setSetting(db, `login_attempts:${cleanEmail}`, JSON.stringify({ count: 0, lockedUntil: 0 }));
  const session = await getSetting(db, "session_owner");
  if (session === account.id) await db.execute("DELETE FROM settings WHERE key='session_owner'");
  return { recovery: next };
}

export async function changePassword(db: LocalDb, owner: string, currentPassword: string, newPassword: string): Promise<boolean> {
  await requireSession(db, owner);
  validatePassword(newPassword, true);
  const rows = await db.select<AccountRow[]>("SELECT * FROM accounts WHERE id=?", [owner]);
  if (!rows.length) unauthorized();
  if (!(await verifyPassword(currentPassword, owner, rows[0].password_hash))) fail(401, "La contraseña actual no coincide.");
  await db.execute("UPDATE accounts SET password_hash=?, epoch=epoch+1 WHERE id=?", [await pbkdf2Hash(newPassword), owner]);
  return true;
}

export async function me(db: LocalDb): Promise<{ id: string }> {
  const session = await getSetting(db, "session_owner");
  if (!session) unauthorized();
  const rows = await db.select<{ id: string }[]>("SELECT id FROM accounts WHERE id=?", [session]);
  if (!rows.length) unauthorized();
  return { id: session as string };
}

export async function logout(db: LocalDb): Promise<void> {
  await db.execute("DELETE FROM settings WHERE key='session_owner'");
}

// ---------------- Años / meses / tableros ----------------
export async function listYears(db: LocalDb, owner: string): Promise<number[]> {
  await requireSession(db, owner);
  return (await db.select<{ year: number }[]>("SELECT year FROM years WHERE owner=? ORDER BY year DESC", [owner])).map((r) => r.year);
}

async function ensureBoards(db: LocalDb, owner: string, year: number): Promise<void> {
  for (let m = 1; m <= 12; m++) {
    await db.execute("INSERT OR IGNORE INTO boards(owner,year,month) VALUES(?,?,?)", [owner, year, m]);
  }
}

export async function createYear(db: LocalDb, owner: string, year: number): Promise<void> {
  await requireSession(db, owner);
  if (!Number.isInteger(year) || year < 1 || year > 9999) fail(422, "Revisa los datos introducidos.");
  const res = await db.select<{ n: number }[]>("SELECT COUNT(*) AS n FROM years WHERE owner=? AND year=?", [owner, year]);
  if (res[0]?.n) fail(409, "Ese año ya existe.");
  await db.execute("BEGIN");
  try {
    await db.execute("INSERT INTO years(owner,year) VALUES(?,?)", [owner, year]);
    await ensureBoards(db, owner, year);
    await db.execute("COMMIT");
  } catch (e) {
    try { await db.execute("ROLLBACK"); } catch { /* noop */ }
    throw e;
  }
}

export async function listMonths(db: LocalDb, owner: string, year: number): Promise<{ month: number; content: Record<string, unknown>; deleted_at: string | null }[]> {
  await requireSession(db, owner);
  if (!Number.isInteger(year) || year < 1 || year > 9999) fail(422, "Revisa los datos introducidos.");
  const years = await db.select<{ year: number }[]>("SELECT year FROM years WHERE owner=? AND year=?", [owner, year]);
  if (!years.length) return [];
  await ensureBoards(db, owner, year);
  const rows = await db.select<{ month: number; content: string; deleted_at: string | null }[]>(
    "SELECT month, content, deleted_at FROM boards WHERE owner=? AND year=? ORDER BY month", [owner, year]);
  return rows.map((r) => ({ month: r.month, content: stripBlocks(parseContent(r.content)), deleted_at: r.deleted_at }));
}

interface BoardRow { version: number; reset_version: number; content: string; deleted_at: string | null; }
interface ItemRow { id: string; kind: string; version: number; content: string; }

async function loadBoard(db: LocalDb, owner: string, year: number, month: number): Promise<BoardRow> {
  if (month < 1 || month > 12) notFound();
  const rows = await db.select<BoardRow[]>(
    "SELECT version, reset_version, content, deleted_at FROM boards WHERE owner=? AND year=? AND month=?", [owner, year, month]);
  if (!rows.length) {
    const years = await db.select<{ year: number }[]>("SELECT year FROM years WHERE owner=? AND year=?", [owner, year]);
    if (!years.length) notFound();
    await db.execute("INSERT OR IGNORE INTO boards(owner,year,month) VALUES(?,?,?)", [owner, year, month]);
    return { version: 0, reset_version: 0, content: "{}", deleted_at: null };
  }
  return rows[0];
}

export async function getBoard(db: LocalDb, owner: string, year: number, month: number, overview: boolean): Promise<{ version: number; resetVersion: number; content: Record<string, unknown>; items: { id: string; kind: string; version: number; content: Record<string, unknown> }[] }> {
  await requireSession(db, owner);
  const board = await loadBoard(db, owner, year, month);
  if (board.deleted_at) notFound();
  const items = await db.select<ItemRow[]>(
    "SELECT id, kind, version, content FROM items WHERE owner=? AND year=? AND month=? AND deleted_at IS NULL ORDER BY created_at DESC, id", [owner, year, month]);
  const content = parseContent(board.content);
  return {
    version: board.version,
    resetVersion: board.reset_version,
    content: overview ? stripBlocks(content) : content,
    items: items.map((i) => {
      const c = parseContent(i.content);
      return {
        id: i.id, kind: i.kind, version: i.version,
        content: overview && (i.kind === "entry" || i.kind === "page") ? { title: c.title } : c,
      };
    }),
  };
}

async function checkMediaRefs(db: LocalDb, owner: string, content: Record<string, unknown>): Promise<void> {
  const refs = [...mediaRefsIn(content)];
  if (!refs.length) return;
  const rows = await db.select<{ relative_path: string }[]>("SELECT relative_path FROM media WHERE owner=?", [owner]);
  const known = new Set(rows.map((r) => r.relative_path));
  for (const ref of refs) {
    if (!known.has(ref)) fail(422, "La foto o canción ya no está disponible en este dispositivo. Vuelve a importarla.");
  }
}

export async function editBoard(db: LocalDb, owner: string, year: number, month: number, version: number, resetVersion: number | undefined, content: unknown): Promise<number> {
  await requireSession(db, owner);
  const text = encodeContent(content);
  const board = await loadBoard(db, owner, year, month);
  if (board.deleted_at) notFound();
  if (resetVersion !== undefined && resetVersion !== board.reset_version) conflict();
  if (version !== board.version) conflict();
  await checkMediaRefs(db, owner, parseContent(text));
  await db.execute("UPDATE boards SET content=?, version=version+1 WHERE owner=? AND year=? AND month=? AND version=? AND deleted_at IS NULL",
    [text, owner, year, month, version]);
  return version + 1;
}

export async function saveItem(db: LocalDb, owner: string, year: number, month: number, id: string, kind: string, version: number, resetVersion: number | undefined, content: unknown): Promise<number> {
  await requireSession(db, owner);
  if (!isUuid(id)) fail(422, "Revisa los datos introducidos.");
  if (!(KINDS as readonly string[]).includes(kind)) fail(422, "Revisa los datos introducidos.");
  if (!Number.isInteger(version) || version < 0) fail(422, "Revisa los datos introducidos.");
  const text = encodeContent(content);
  const board = await loadBoard(db, owner, year, month);
  if (board.deleted_at) notFound();
  if (resetVersion !== undefined && resetVersion !== board.reset_version) conflict();
  await checkMediaRefs(db, owner, parseContent(text));
  if (version === 0) {
    const existing = await db.select<ItemRow[]>("SELECT id, kind, version, content FROM items WHERE owner=? AND id=?", [owner, id]);
    if (existing.length) {
      const e = existing[0];
      if (e.kind === kind && e.content === text) return e.version;
      conflict();
    }
    await db.execute("INSERT INTO items(id,owner,year,month,kind,version,content) VALUES(?,?,?,?,?,1,?)",
      [id, owner, year, month, kind, text]);
    return 1;
  }
  const rows = await db.select<ItemRow[]>("SELECT id, kind, version, content FROM items WHERE owner=? AND id=?", [owner, id]);
  if (!rows.length) notFound();
  const current = rows[0];
  if (current.kind !== kind) conflict();
  if (current.version !== version) {
    const active = await db.select<{ n: number }[]>(
      "SELECT COUNT(*) AS n FROM items WHERE owner=? AND id=? AND deleted_at IS NULL", [owner, id]);
    if (!active[0]?.n) notFound();
    conflict();
  }
  await db.execute("UPDATE items SET content=?, version=version+1 WHERE owner=? AND id=? AND version=? AND deleted_at IS NULL",
    [text, owner, id, version]);
  return version + 1;
}

export async function getItem(db: LocalDb, owner: string, year: number, month: number, id: string): Promise<{ id: string; kind: string; version: number; content: Record<string, unknown> }> {
  await requireSession(db, owner);
  const rows = await db.select<ItemRow[]>(
    "SELECT id, kind, version, content FROM items WHERE owner=? AND id=? AND year=? AND month=? AND deleted_at IS NULL", [owner, id, year, month]);
  if (!rows.length) notFound();
  return { id: rows[0].id, kind: rows[0].kind, version: rows[0].version, content: parseContent(rows[0].content) };
}

export async function deleteItem(db: LocalDb, owner: string, id: string): Promise<void> {
  await requireSession(db, owner);
  const rows = await db.select<{ year: number; month: number; deleted_at: string | null }[]>(
    "SELECT year, month, deleted_at FROM items WHERE owner=? AND id=?", [owner, id]);
  if (!rows.length || rows[0].deleted_at) notFound();
  const board = await loadBoard(db, owner, rows[0].year, rows[0].month);
  if (board.deleted_at) notFound();
  await db.execute("UPDATE items SET deleted_at=?, version=version+1 WHERE owner=? AND id=? AND deleted_at IS NULL", [nowIso(), owner, id]);
}

export async function deleteBoard(db: LocalDb, owner: string, year: number, month: number): Promise<void> {
  await requireSession(db, owner);
  const board = await loadBoard(db, owner, year, month);
  if (board.deleted_at) notFound();
  await db.execute("UPDATE boards SET deleted_at=?, version=version+1 WHERE owner=? AND year=? AND month=? AND deleted_at IS NULL",
    [nowIso(), owner, year, month]);
}

export async function clearBoard(db: LocalDb, owner: string, year: number, month: number, version: number): Promise<void> {
  await requireSession(db, owner);
  const board = await loadBoard(db, owner, year, month);
  if (board.deleted_at) notFound();
  if (version !== board.version) conflict();
  await db.execute("BEGIN");
  try {
    await db.execute("UPDATE boards SET content='{}', version=version+1, reset_version=reset_version+1 WHERE owner=? AND year=? AND month=? AND version=?",
      [owner, year, month, version]);
    await db.execute("DELETE FROM items WHERE owner=? AND year=? AND month=?", [owner, year, month]);
    const server = `/boards/${year}/${month}`;
    await db.execute("DELETE FROM drafts WHERE user=? AND (path=? OR path LIKE ?)", [owner, server, server + "/%"]);
    await db.execute("COMMIT");
  } catch (e) {
    try { await db.execute("ROLLBACK"); } catch { /* noop */ }
    throw e;
  }
}

// ---------------- Papelera ----------------
export interface TrashRow { id: string | null; kind: string; year: number; month: number; content: Record<string, unknown>; deleted_at: string; }

export async function listTrash(db: LocalDb, owner: string): Promise<TrashRow[]> {
  await requireSession(db, owner);
  const cutoff = new Date(Date.now() - TRASH_RETENTION_DAYS * 86400000).toISOString();
  const boards = await db.select<{ year: number; month: number; content: string; deleted_at: string }[]>(
    "SELECT year, month, content, deleted_at FROM boards WHERE owner=? AND deleted_at IS NOT NULL AND deleted_at>? ORDER BY deleted_at DESC", [owner, cutoff]);
  const items = await db.select<{ id: string; kind: string; year: number; month: number; content: string; deleted_at: string }[]>(
    `SELECT i.id, i.kind, i.year, i.month, i.content, i.deleted_at FROM items i
     JOIN boards b ON b.owner=i.owner AND b.year=i.year AND b.month=i.month
     WHERE i.owner=? AND i.deleted_at IS NOT NULL AND i.deleted_at>? AND b.deleted_at IS NULL ORDER BY i.deleted_at DESC`,
    [owner, cutoff]);
  const rows: TrashRow[] = [
    ...boards.map((b) => ({ id: null, kind: "board", year: b.year, month: b.month, content: parseContent(b.content), deleted_at: b.deleted_at })),
    ...items.map((i) => ({ id: i.id, kind: i.kind, year: i.year, month: i.month, content: parseContent(i.content), deleted_at: i.deleted_at })),
  ];
  rows.sort((a, b) => b.deleted_at.localeCompare(a.deleted_at));
  return rows;
}

export async function restoreItem(db: LocalDb, owner: string, id: string): Promise<void> {
  await requireSession(db, owner);
  const cutoff = new Date(Date.now() - TRASH_RETENTION_DAYS * 86400000).toISOString();
  const rows = await db.select<{ year: number; month: number; deleted_at: string }[]>(
    "SELECT year, month, deleted_at FROM items WHERE owner=? AND id=? AND deleted_at IS NOT NULL AND deleted_at>?", [owner, id, cutoff]);
  if (!rows.length) notFound();
  const board = await loadBoard(db, owner, rows[0].year, rows[0].month);
  if (board.deleted_at) notFound();
  await db.execute("UPDATE items SET deleted_at=NULL, version=version+1 WHERE owner=? AND id=?", [owner, id]);
}

export async function restoreBoard(db: LocalDb, owner: string, year: number, month: number): Promise<void> {
  await requireSession(db, owner);
  const cutoff = new Date(Date.now() - TRASH_RETENTION_DAYS * 86400000).toISOString();
  const board = await loadBoard(db, owner, year, month);
  if (!board.deleted_at || board.deleted_at <= cutoff) notFound();
  await db.execute("UPDATE boards SET deleted_at=NULL, version=version+1 WHERE owner=? AND year=? AND month=?", [owner, year, month]);
}

function resetTrashedBoard(db: LocalDb, owner: string, year: number, month: number): Promise<void> {
  return db.execute(
    "UPDATE boards SET deleted_at=NULL, content='{}', version=version+1, reset_version=reset_version+1 WHERE owner=? AND year=? AND month=?",
    [owner, year, month]);
}

export async function purgeExpired(db: LocalDb, owner: string): Promise<{ items: number; boards: number }> {
  await requireSession(db, owner);
  const cutoff = new Date(Date.now() - TRASH_RETENTION_DAYS * 86400000).toISOString();
  const expiredBoards = await db.select<{ year: number; month: number }[]>(
    "SELECT year, month FROM boards WHERE owner=? AND deleted_at IS NOT NULL AND deleted_at<=? ORDER BY deleted_at LIMIT 100", [owner, cutoff]);
  let boards = 0;
  await db.execute("BEGIN");
  try {
    for (const b of expiredBoards) {
      await db.execute("DELETE FROM items WHERE owner=? AND year=? AND month=?", [owner, b.year, b.month]);
      await resetTrashedBoard(db, owner, b.year, b.month);
      boards++;
    }
    const itemsRes = await db.select<{ n: number }[]>(
      "SELECT COUNT(*) AS n FROM items WHERE owner=? AND deleted_at IS NOT NULL AND deleted_at<=?", [owner, cutoff]);
    await db.execute("DELETE FROM items WHERE owner=? AND deleted_at IS NOT NULL AND deleted_at<=?", [owner, cutoff]);
    await db.execute("COMMIT");
    return { items: itemsRes[0]?.n ?? 0, boards };
  } catch (e) {
    try { await db.execute("ROLLBACK"); } catch { /* noop */ }
    throw e;
  }
}

export async function emptyTrash(db: LocalDb, owner: string): Promise<{ items: number; boards: number }> {
  await requireSession(db, owner);
  const boardsList = await db.select<{ year: number; month: number }[]>(
    "SELECT year, month FROM boards WHERE owner=? AND deleted_at IS NOT NULL", [owner]);
  const itemsRes = await db.select<{ n: number }[]>(
    "SELECT COUNT(*) AS n FROM items WHERE owner=? AND deleted_at IS NOT NULL", [owner]);
  await db.execute("BEGIN");
  try {
    for (const b of boardsList) {
      await db.execute("DELETE FROM items WHERE owner=? AND year=? AND month=?", [owner, b.year, b.month]);
      await resetTrashedBoard(db, owner, b.year, b.month);
    }
    await db.execute("DELETE FROM items WHERE owner=? AND deleted_at IS NOT NULL", [owner]);
    await db.execute("COMMIT");
    return { items: itemsRes[0]?.n ?? 0, boards: boardsList.length };
  } catch (e) {
    try { await db.execute("ROLLBACK"); } catch { /* noop */ }
    throw e;
  }
}

export async function deleteTrashItem(db: LocalDb, owner: string, id: string): Promise<void> {
  await requireSession(db, owner);
  const rows = await db.select<{ id: string }[]>("SELECT id FROM items WHERE owner=? AND id=? AND deleted_at IS NOT NULL", [owner, id]);
  if (!rows.length) notFound();
  await db.execute("DELETE FROM items WHERE owner=? AND id=?", [owner, id]);
}

export async function deleteTrashBoard(db: LocalDb, owner: string, year: number, month: number): Promise<void> {
  await requireSession(db, owner);
  const board = await loadBoard(db, owner, year, month);
  if (!board.deleted_at) notFound();
  await db.execute("BEGIN");
  try {
    await db.execute("DELETE FROM items WHERE owner=? AND year=? AND month=?", [owner, year, month]);
    await resetTrashedBoard(db, owner, year, month);
    await db.execute("COMMIT");
  } catch (e) {
    try { await db.execute("ROLLBACK"); } catch { /* noop */ }
    throw e;
  }
}

// ---------------- Borradores (SQLite, única fuente en Desktop) ----------------
export interface DraftRow {
  key: string; user: string; path: string; kind?: string; field?: string;
  original?: unknown; resetVersion?: number; version: number; content: Record<string, unknown>; token: string;
}
function draftToRow(d: DraftRow): unknown[] {
  return [d.key, d.user, d.path, d.kind ?? null, d.field ?? null,
    d.original === undefined ? null : JSON.stringify(d.original),
    d.resetVersion ?? 0, d.version, JSON.stringify(d.content), d.token];
}
function rowToDraft(r: Record<string, unknown>): DraftRow {
  return {
    key: String(r.key), user: String(r.user), path: String(r.path),
    kind: (r.kind as string) ?? undefined, field: (r.field as string) ?? undefined,
    original: r.original ? JSON.parse(String(r.original)) : undefined,
    resetVersion: Number(r.reset_version ?? 0), version: Number(r.version ?? 0),
    content: parseContent(r.content), token: String(r.token),
  };
}
export async function draftPut(db: LocalDb, d: DraftRow): Promise<void> {
  if (!d.key || !d.user || !d.path) fail(422, "Revisa los datos introducidos.");
  await db.execute(
    `INSERT INTO drafts(key,user,path,kind,field,original,reset_version,version,content,token,updated_at)
     VALUES(?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(key) DO UPDATE SET
     user=excluded.user,path=excluded.path,kind=excluded.kind,field=excluded.field,
     original=excluded.original,reset_version=excluded.reset_version,version=excluded.version,
     content=excluded.content,token=excluded.token,updated_at=excluded.updated_at`,
    [...draftToRow(d), nowIso()]);
}
export async function draftGet(db: LocalDb, key: string): Promise<DraftRow | null> {
  const rows = await db.select<Record<string, unknown>[]>("SELECT * FROM drafts WHERE key=?", [key]);
  return rows.length ? rowToDraft(rows[0]) : null;
}
export async function draftDelete(db: LocalDb, key: string): Promise<void> {
  await db.execute("DELETE FROM drafts WHERE key=?", [key]);
}
export async function draftList(db: LocalDb, user: string): Promise<DraftRow[]> {
  const rows = await db.select<Record<string, unknown>[]>(
    "SELECT * FROM drafts WHERE user=? ORDER BY updated_at DESC", [user]);
  return rows.map(rowToDraft);
}

// ---------------- Medios (metadatos; los bytes viven en disco) ----------------
export async function registerMedia(db: LocalDb, owner: string, relative: string, kind: string, mime: string, size: number, checksum: string, thumb?: string | null): Promise<void> {
  if (size > MAX_MEDIA_BYTES) fail(413, "El archivo o la cuota supera el límite.");
  await db.execute(
    `INSERT INTO media(id,owner,relative_path,kind,mime,size_bytes,checksum,thumb_path)
     VALUES(?,?,?,?,?,?,?,?) ON CONFLICT(relative_path) DO UPDATE SET
     kind=excluded.kind,mime=excluded.mime,size_bytes=excluded.size_bytes,
     checksum=excluded.checksum,thumb_path=COALESCE(excluded.thumb_path, media.thumb_path)`,
    [randomUuid(), owner, relative, kind, mime, size, checksum, thumb ?? null]);
}
export async function mediaExists(db: LocalDb, owner: string, relative: string): Promise<boolean> {
  const rows = await db.select<{ n: number }[]>("SELECT COUNT(*) AS n FROM media WHERE owner=? AND relative_path=?", [owner, relative]);
  return (rows[0]?.n ?? 0) > 0;
}
export async function mediaByOwner(db: LocalDb, owner: string): Promise<{ relative_path: string; size_bytes: number; created_at: string }[]> {
  return db.select("SELECT relative_path, size_bytes, created_at FROM media WHERE owner=?", [owner]);
}
async function referencedMedia(db: LocalDb, owner: string, includeTrash: boolean): Promise<Set<string>> {
  const refs = new Set<string>();
  const boards = await db.select<{ content: string; deleted_at: string | null }[]>(
    "SELECT content, deleted_at FROM boards WHERE owner=?", [owner]);
  const items = await db.select<{ content: string; deleted_at: string | null }[]>(
    "SELECT content, deleted_at FROM items WHERE owner=?", [owner]);
  for (const b of boards) if (includeTrash || !b.deleted_at) mediaRefsIn(parseContent(b.content), refs);
  for (const i of items) if (includeTrash || !i.deleted_at) mediaRefsIn(parseContent(i.content), refs);
  return refs;
}
export async function mediaOrphans(db: LocalDb, owner: string): Promise<{ relative: string; size: number; created_at: string }[]> {
  await requireSession(db, owner);
  const grace = new Date(Date.now() - 86400000).toISOString();
  const refs = await referencedMedia(db, owner, true);
  const all = await mediaByOwner(db, owner);
  return all.filter((m) => !refs.has(m.relative_path) && m.created_at < grace)
    .map((m) => ({ relative: m.relative_path, size: m.size_bytes, created_at: m.created_at }));
}
export async function mediaCleanup(db: LocalDb, owner: string, relatives: string[]): Promise<number> {
  await requireSession(db, owner);
  let n = 0;
  for (const rel of relatives) {
    await db.execute("DELETE FROM media WHERE owner=? AND relative_path=?", [owner, rel]);
    n++;
  }
  return n;
}
export async function deleteMediaRow(db: LocalDb, owner: string, relative: string): Promise<boolean> {
  const refs = await referencedMedia(db, owner, true);
  if (refs.has(relative)) return false;
  await db.execute("DELETE FROM media WHERE owner=? AND relative_path=?", [owner, relative]);
  return true;
}

/** Espacio: el llamador aporta los tamaños medidos en disco; aquí se
 *  calcula la parte de papelera desde las referencias. */
export async function storageInfo(db: LocalDb, owner: string, disk: { dbBytes: number; mediaBytes: number; thumbsBytes: number }): Promise<{
  dataDir: string; schemaVersion: number; appVersion: string;
  dbBytes: number; mediaBytes: number; thumbsBytes: number; trashBytes: number; totalBytes: number;
}> {
  await requireSession(db, owner);
  const allRefs = await referencedMedia(db, owner, true);
  const activeRefs = await referencedMedia(db, owner, false);
  const trashOnly = [...allRefs].filter((r) => !activeRefs.has(r));
  const sizes = new Map((await mediaByOwner(db, owner)).map((m) => [m.relative_path, m.size_bytes]));
  const trashBytes = trashOnly.reduce((s, r) => s + (sizes.get(r) ?? 0), 0);
  const total = disk.dbBytes + disk.mediaBytes + disk.thumbsBytes;
  return {
    dataDir: "", schemaVersion: SCHEMA_VERSION, appVersion: "1.0.0",
    dbBytes: disk.dbBytes, mediaBytes: disk.mediaBytes, thumbsBytes: disk.thumbsBytes,
    trashBytes, totalBytes: total,
  };
}

// ---------------- Export / import de recuerdos ----------------
export async function exportData(db: LocalDb, owner: string): Promise<Record<string, unknown>> {
  await requireSession(db, owner);
  const years = await listYears(db, owner);
  const outYears: unknown[] = [];
  let count = 0;
  for (const year of years) {
    const boards: unknown[] = [];
    for (let m = 1; m <= 12; m++) {
      const board = await loadBoard(db, owner, year, m);
      if (board.deleted_at) continue;
      const items = await db.select<ItemRow[]>(
        "SELECT id, kind, version, content FROM items WHERE owner=? AND year=? AND month=? AND deleted_at IS NULL ORDER BY created_at DESC, id", [owner, year, m]);
      count += items.length;
      boards.push({ month: m, content: parseContent(board.content), items: items.map((i) => ({ id: i.id, kind: i.kind, content: parseContent(i.content) })) });
    }
    outYears.push({ year, boards });
  }
  return { format: "vala-export", format_version: 1, exported_at: nowIso(), owner, count, years: outYears };
}

export async function importData(db: LocalDb, owner: string, data: unknown): Promise<{ importedBoards: number; importedItems: number; skipped: number }> {
  await requireSession(db, owner);
  if (!data || typeof data !== "object") fail(422, "Archivo de importación inválido.");
  const doc = data as Record<string, unknown>;
  if (doc.format !== "vala-export" || doc.format_version !== 1 || !Array.isArray(doc.years)) {
    fail(422, "Archivo de importación inválido: formato no reconocido.");
  }
  let importedBoards = 0, importedItems = 0, skipped = 0;
  for (const y of doc.years as Record<string, unknown>[]) {
    const year = Number(y.year);
    if (!Number.isInteger(year) || year < 1 || year > 9999 || !Array.isArray(y.boards)) { skipped++; continue; }
    const hasYear = (await db.select<{ n: number }[]>("SELECT COUNT(*) AS n FROM years WHERE owner=? AND year=?", [owner, year]))[0]?.n;
    if (!hasYear) {
      await db.execute("INSERT INTO years(owner,year) VALUES(?,?)", [owner, year]);
      await ensureBoards(db, owner, year);
    }
    for (const b of y.boards as Record<string, unknown>[]) {
      const month = Number(b.month);
      if (!Number.isInteger(month) || month < 1 || month > 12) { skipped++; continue; }
      await db.execute("BEGIN");
      try {
        const board = await loadBoard(db, owner, year, month);
        if (!board.deleted_at && b.content && typeof b.content === "object") {
          const merged = { ...parseContent(board.content), ...(b.content as Record<string, unknown>) };
          await db.execute("UPDATE boards SET content=?, version=version+1 WHERE owner=? AND year=? AND month=?",
            [JSON.stringify(merged), owner, year, month]);
          importedBoards++;
        }
        if (Array.isArray(b.items)) {
          for (const it of b.items as Record<string, unknown>[]) {
            if (!it || typeof it.content !== "object" || !(KINDS as readonly string[]).includes(String(it.kind))) { skipped++; continue; }
            let id = String(it.id ?? "");
            const exists = id && isUuid(id)
              ? (await db.select<{ n: number }[]>("SELECT COUNT(*) AS n FROM items WHERE owner=? AND id=?", [owner, id]))[0]?.n
              : 0;
            if (exists) id = randomUuid();
            if (!id || !isUuid(id)) id = randomUuid();
            await db.execute("INSERT INTO items(id,owner,year,month,kind,version,content) VALUES(?,?,?,?,?,1,?)",
              [id, owner, year, month, String(it.kind), JSON.stringify(it.content)]);
            importedItems++;
          }
        }
        await db.execute("COMMIT");
      } catch {
        try { await db.execute("ROLLBACK"); } catch { /* noop */ }
        skipped++;
      }
    }
  }
  return { importedBoards, importedItems, skipped };
}
