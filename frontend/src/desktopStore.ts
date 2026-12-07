// VALA Desktop — capa local pura (sin DOM, sin Tauri, sin Dexie).
// Este módulo es importable desde Node (tests) y desde el navegador.
// Contiene: migraciones versionadas, validación de medios/rutas y un
// escritor/lector ZIP mínimo (método STORE) para el formato .vala.
// La vía web (Spring Boot + PostgreSQL + R2) no usa nada de aquí.

export const SCHEMA_VERSION = 3;
export const APP_VERSION = "1.0.0";
export const MAX_MEDIA_BYTES = 25 * 1024 * 1024;
export const MAX_EXPORT_BYTES = 50 * 1024 * 1024;
export const TRASH_RETENTION_DAYS = 7;
export const LOGIN_MAX_ATTEMPTS = 5;
export const LOGIN_LOCK_MS = 10 * 60 * 1000;

export interface LocalDb {
  execute(sql: string, params?: unknown[]): Promise<void>;
  /** T es el tipo completo del resultado (normalmente un array de filas). */
  select<T>(sql: string, params?: unknown[]): Promise<T>;
}

/** Migraciones versionadas. Cada una corre una sola vez, en transacción,
 *  y solo después se registra su versión en schema_migrations. */
export const MIGRATIONS: { version: number; sql: string }[] = [
  {
    version: 1,
    sql: `
CREATE TABLE IF NOT EXISTS schema_migrations(version INTEGER PRIMARY KEY);
CREATE TABLE IF NOT EXISTS accounts(
  id TEXT PRIMARY KEY, name TEXT NOT NULL DEFAULT '',
  email TEXT UNIQUE NOT NULL, password_hash TEXT NOT NULL,
  recovery_hash TEXT NOT NULL DEFAULT '', epoch INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP);
CREATE TABLE IF NOT EXISTS years(owner TEXT NOT NULL, year INTEGER NOT NULL, PRIMARY KEY(owner, year));
CREATE TABLE IF NOT EXISTS boards(
  owner TEXT NOT NULL, year INTEGER NOT NULL, month INTEGER NOT NULL,
  version INTEGER NOT NULL DEFAULT 0, reset_version INTEGER NOT NULL DEFAULT 0,
  content TEXT NOT NULL DEFAULT '{}', deleted_at TEXT,
  PRIMARY KEY(owner, year, month));
CREATE TABLE IF NOT EXISTS items(
  id TEXT PRIMARY KEY, owner TEXT NOT NULL, year INTEGER NOT NULL, month INTEGER NOT NULL,
  kind TEXT NOT NULL, version INTEGER NOT NULL DEFAULT 0, content TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP, deleted_at TEXT,
  FOREIGN KEY(owner, year, month) REFERENCES boards(owner, year, month) ON DELETE CASCADE);
CREATE TABLE IF NOT EXISTS settings(key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS drafts(
  key TEXT PRIMARY KEY, user TEXT NOT NULL, path TEXT NOT NULL, kind TEXT, field TEXT,
  original TEXT, reset_version INTEGER NOT NULL DEFAULT 0, version INTEGER NOT NULL DEFAULT 0,
  content TEXT NOT NULL, token TEXT NOT NULL,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP);
CREATE TABLE IF NOT EXISTS media(
  id TEXT PRIMARY KEY, owner TEXT NOT NULL, relative_path TEXT UNIQUE NOT NULL,
  kind TEXT NOT NULL, mime TEXT NOT NULL DEFAULT '', size_bytes INTEGER NOT NULL DEFAULT 0,
  checksum TEXT NOT NULL DEFAULT '', thumb_path TEXT,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP, refcount INTEGER NOT NULL DEFAULT 0);
`,
  },
  {
    version: 2,
    sql: `
CREATE INDEX IF NOT EXISTS idx_items_board ON items(owner, year, month, deleted_at);
CREATE INDEX IF NOT EXISTS idx_items_trash ON items(owner, deleted_at);
CREATE INDEX IF NOT EXISTS idx_boards_year ON boards(owner, year);
CREATE INDEX IF NOT EXISTS idx_media_owner ON media(owner, relative_path);
CREATE INDEX IF NOT EXISTS idx_drafts_user ON drafts(user);
CREATE INDEX IF NOT EXISTS idx_accounts_email ON accounts(email);
`,
  },
  {
    version: 3,
    sql: `
INSERT OR IGNORE INTO settings(key, value) VALUES('schema_version', '3');
INSERT OR IGNORE INTO settings(key, value) VALUES('app_version', '1.0.0');
`,
  },
];

export function isTauri(): boolean {
  return typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;
}

export const IMAGE_EXTS = ["png", "jpg", "jpeg", "webp", "gif"] as const;
export const AUDIO_EXTS = ["mp3", "m4a", "aac", "ogg", "opus", "wav", "flac"] as const;

export function mediaKind(ext: string, audio: boolean): "image" | "audio" | null {
  const e = ext.toLowerCase();
  if (audio) return (AUDIO_EXTS as readonly string[]).includes(e) ? "audio" : null;
  return (IMAGE_EXTS as readonly string[]).includes(e) ? "image" : null;
}

export function mimeForExt(ext: string): string {
  return (
    {
      png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", webp: "image/webp",
      gif: "image/gif", mp3: "audio/mpeg", m4a: "audio/mp4", aac: "audio/aac",
      ogg: "audio/ogg", opus: "audio/opus", wav: "audio/wav", flac: "audio/flac",
    } as Record<string, string>
  )[ext.toLowerCase()] ?? "application/octet-stream";
}

/** Firma mágica real de los primeros bytes. No confiar solo en la extensión. */
export function signatureMatches(ext: string, bytes: Uint8Array): boolean {
  const h = (i: number) => bytes[i];
  const ascii = (o: number, s: string) =>
    [...s].every((c, i) => bytes[o + i] === c.charCodeAt(0));
  switch (ext.toLowerCase()) {
    case "png": return h(0) === 0x89 && ascii(1, "PNG");
    case "jpg": case "jpeg": return h(0) === 0xff && h(1) === 0xd8 && h(2) === 0xff;
    case "gif": return ascii(0, "GIF8");
    case "webp": return ascii(0, "RIFF") && ascii(8, "WEBP");
    case "mp3": return ascii(0, "ID3") || (h(0) === 0xff && (h(1) & 0xe0) === 0xe0);
    case "m4a": case "aac": return ascii(4, "ftyp") || (h(0) === 0xff && (h(1) & 0xf0) === 0xf0);
    case "ogg": case "opus": return ascii(0, "OggS");
    case "wav": return ascii(0, "RIFF") && ascii(8, "WAVE");
    case "flac": return ascii(0, "fLaC");
    default: return false;
  }
}

/** Ruta relativa segura dentro de la carpeta de datos: media/<uuid>.<ext> o thumbs/<uuid>.webp */
export function isSafeRelativePath(rel: string): boolean {
  if (!rel || rel.includes("\\") || rel.startsWith("/") || rel.includes("..")) return false;
  return /^(media|thumbs)\/[A-Za-z0-9][A-Za-z0-9._-]*$/.test(rel) && !rel.includes("//");
}

export function relativeMediaPath(id: string, ext: string): string {
  return `media/${id}.${ext.toLowerCase()}`;
}

/** Extrae la referencia relativa de una URL guardada vieja (absoluta,
 *  asset:// o convertFileSrc) si apunta a media/ o thumbs/. */
export function relativeFromStoredUrl(value: unknown): string | null {
  if (typeof value !== "string" || !value) return null;
  if (isSafeRelativePath(value)) return value;
  const m = value.match(/(?:media|thumbs)\/([A-Za-z0-9][A-Za-z0-9._-]*)/);
  if (m) {
    const rel = value.slice(value.indexOf(m[0].startsWith("media") ? "media/" : "thumbs/"));
    return isSafeRelativePath(rel) ? rel : null;
  }
  return null;
}

export function isUuid(value: string): boolean {
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value);
}

export function randomUuid(): string {
  return globalThis.crypto?.randomUUID
    ? globalThis.crypto.randomUUID()
    : "xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx".replace(/[xy]/g, (c) => {
        const r = (Math.random() * 16) | 0;
        return (c === "x" ? r : (r & 0x3) | 0x8).toString(16);
      });
}

export async function sha256Hex(data: string | Uint8Array): Promise<string> {
  const bytes = typeof data === "string" ? new TextEncoder().encode(data) : data;
  const digest = await globalThis.crypto.subtle.digest("SHA-256", bytes as BufferSource);
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/** Recorre un contenido y devuelve las referencias media/ o thumbs/ que contiene. */
export function mediaRefsIn(value: unknown, out = new Set<string>()): Set<string> {
  if (typeof value === "string") {
    const rel = relativeFromStoredUrl(value);
    if (rel) out.add(rel);
  } else if (Array.isArray(value)) {
    value.forEach((v) => mediaRefsIn(v, out));
  } else if (value && typeof value === "object") {
    Object.values(value).forEach((v) => mediaRefsIn(v, out));
  }
  return out;
}

export function formatBytes(n: number): string {
  if (!Number.isFinite(n) || n < 0) return "0 B";
  const units = ["B", "KB", "MB", "GB"];
  let v = n, i = 0;
  while (v >= 1024 && i < units.length - 1) { v /= 1024; i++; }
  return `${v >= 100 ? Math.round(v) : v.toFixed(1)} ${units[i]}`;
}

export function nowIso(): string {
  return new Date().toISOString();
}

export function trashExpiredIso(): string {
  return new Date(Date.now() - TRASH_RETENTION_DAYS * 86400000).toISOString();
}

// ---- ZIP mínimo (STORE, sin compresión) para el formato .vala ---------
// Estructura: entradas con CRC32, cabecera local + directorio central.
// Suficiente para backup/restore sin dependencias y legible por cualquier unzip.

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

export function crc32(data: Uint8Array): number {
  let c = 0xffffffff;
  for (let i = 0; i < data.length; i++) c = CRC_TABLE[(c ^ data[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

export function zipStore(files: { path: string; data: Uint8Array }[]): Uint8Array {
  const chunks: Uint8Array[] = [];
  const central: Uint8Array[] = [];
  let offset = 0;
  const enc = new TextEncoder();
  const u16 = (v: number) => new Uint8Array([v & 0xff, (v >> 8) & 0xff]);
  const u32 = (v: number) => new Uint8Array([
    v & 0xff, (v >> 8) & 0xff, (v >> 16) & 0xff, (v >> 24) & 0xff,
  ]);
  const concat = (...parts: Uint8Array[]) => {
    const total = parts.reduce((s, p) => s + p.length, 0);
    const out = new Uint8Array(total);
    let o = 0;
    for (const p of parts) { out.set(p, o); o += p.length; }
    return out;
  };
  for (const f of files) {
    const name = enc.encode(f.path.replace(/\\/g, "/"));
    const crc = crc32(f.data);
    const local = concat(
      u32(0x04034b50), u16(20), u16(0x0800), u16(0), u16(0), u16(0),
      u32(crc), u32(f.data.length), u32(f.data.length),
      u16(name.length), u16(0), name, f.data,
    );
    chunks.push(local);
    central.push(concat(
      u32(0x02014b50), u16(20), u16(20), u16(0x0800), u16(0), u16(0), u16(0),
      u32(crc), u32(f.data.length), u32(f.data.length),
      u16(name.length), u16(0), u16(0), u16(0), u16(0), u32(0), u32(offset), name,
    ));
    offset += local.length;
  }
  const centralDir = concat(...central);
  const end = concat(
    u32(0x06054b50), u16(0), u16(0), u16(files.length), u16(files.length),
    u32(centralDir.length), u32(offset), u16(0),
  );
  return concat(...chunks, centralDir, end);
}

/** Lee un ZIP STORE (y también entradas deflateadas las rechaza con error claro). */
export function unzipStore(bytes: Uint8Array): Map<string, Uint8Array> {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const result = new Map<string, Uint8Array>();
  let offset = 0;
  const dec = new TextDecoder();
  while (offset + 4 <= bytes.length) {
    const sig = view.getUint32(offset, true);
    if (sig === 0x02014b50 || sig === 0x06054b50) break;
    if (sig !== 0x04034b50) throw new Error("Archivo de respaldo inválido: no es un ZIP válido.");
    const method = view.getUint16(offset + 8, true);
    if (method !== 0) throw new Error("Archivo de respaldo inválido: entrada comprimida no soportada.");
    const crc = view.getUint32(offset + 14, true);
    const size = view.getUint32(offset + 18, true);
    const nameLen = view.getUint16(offset + 26, true);
    const extraLen = view.getUint16(offset + 28, true);
    const name = dec.decode(bytes.subarray(offset + 30, offset + 30 + nameLen));
    const dataStart = offset + 30 + nameLen + extraLen;
    const data = bytes.slice(dataStart, dataStart + size);
    if (crc32(data) !== crc) throw new Error(`Archivo de respaldo inválido: checksum de ${name} no coincide.`);
    if (name && !name.endsWith("/")) result.set(name, data);
    offset = dataStart + size;
  }
  if (!result.size) throw new Error("Archivo de respaldo inválido: está vacío.");
  return result;
}
