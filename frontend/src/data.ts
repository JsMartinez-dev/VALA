import Dexie, { type Table } from "dexie";
import {
  SCHEMA_VERSION, APP_VERSION, MAX_MEDIA_BYTES, mediaKind,
  mimeForExt, relativeFromStoredUrl, relativeMediaPath, sha256Hex, signatureMatches,
  zipStore, unzipStore, formatBytes,
  type LocalDb,
} from "./desktopStore";
import * as core from "./desktopCore";
import { LocalError } from "./desktopCore";

export type Kind =
  | "entry"
  | "memory"
  | "photo"
  | "track"
  | "favorite"
  | "learning"
  | "goal"
  | "page";
export const monthFields = {
  title: "Título", text: "Descripción", quote: "Frase del mes", image: "Portada",
  polaroidImage: "Foto pegada", reflectionImage: "Foto de la reflexión",
  blocks: "Mi diario", reflectionText: "Así se sintió este mes",
} as const;
export type MonthField = keyof typeof monthFields;
export type Content = {
  polaroidImage?: string;
  reflectionImage?: string;
  reflectionText?: string;
  title?: string;
  text?: string;
  date?: string;
  url?: string;
  image?: string;
  blocks?: any[];
  done?: boolean;
  category?: string;
  quote?: string;
};
export type Item = {
  id: string;
  kind: Kind;
  version: number;
  content: Content;
};
export type Board = { version: number; resetVersion?: number; content: Content; items: Item[] };
export const names: Record<Kind, string> = {
  entry: "Mi diario",
  memory: "Recuerdos",
  photo: "Fotografías",
  track: "Mi playlist",
  favorite: "Favoritos",
  learning: "Aprendizajes",
  goal: "Intenciones",
  page: "Páginas personales",
};
export const months = Array.from({ length: 12 }, (_, i) =>
  new Intl.DateTimeFormat("es-CO", { month: "long" }).format(
    new Date(2026, i, 1),
  ),
).map((s) => s[0].toUpperCase() + s.slice(1));

export class HttpError extends Error {
  constructor(public status: number, code?: string, message?: string) {
    super(
      message ||
      ({
        AUDIO_PROCESSING_BUSY: "Hay otras canciones procesándose. Inténtalo en unos segundos.",
        AUDIO_PROCESSING_TIMEOUT: "La optimización del audio tardó demasiado. Intenta con un archivo más corto.",
        AUDIO_PROCESSING_UNAVAILABLE: "La optimización del audio no está disponible en este momento.",
        AUDIO_PROCESSING_FAILED: "No se pudo procesar este audio. Comprueba que el archivo se reproduce correctamente.",
      } as Record<string, string>)[code ?? ""] ||
      (
        {
          401: "Inicia sesión para continuar.",
          403: "Revisa el código de acceso.",
          404: "Este contenido ya no está disponible.",
          409: "El contenido cambió en otra sesión.",
          413: "El archivo o la cuota supera el límite.",
          415: "Este formato de archivo no es compatible.",
          422: "Revisa los datos introducidos.",
          429: "Demasiados intentos. Vuelve en diez minutos.",
        } as Record<number, string>
      )[status] || "No se pudo completar la operación.",
    );
  }
}
export const toHttpError = (e: unknown): HttpError => {
  if (e instanceof HttpError) return e;
  if (e instanceof LocalError) return new HttpError(e.status, undefined, e.message);
  const text = e instanceof Error ? e.message : String(e);
  const m = text.match(/^(\d{3})\s+(.*)$/s);
  if (m) return new HttpError(Number(m[1]), undefined, m[2]);
  return new HttpError(500, undefined, "No se pudo completar la operación.");
};

export let expectedOwner = "";
export const sessionChannel = typeof BroadcastChannel === "undefined"
  ? null : new BroadcastChannel("entre-dias-session");
export function setOwner(id: string) {
  expectedOwner = id;
}
export function isDesktop(): boolean {
  return typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;
}

export async function api<T = any>(
  path: string,
  method = "GET",
  data?: unknown,
  owner = expectedOwner,
  signal?: AbortSignal,
): Promise<T> {
  if (isDesktop()) return desktopApi(path, method, data, owner) as Promise<T>;
  const upload = data instanceof FormData;
  const publicPath = ["/register", "/login", "/recover", "/health", "/me"].includes(path);
  if (owner !== expectedOwner || (!publicPath && !owner)) throw new HttpError(401);
  const res = await fetch("/api/v1" + path, {
    signal,
    method,
    headers: {
      "X-Entre-Dias": "journal",
      ...(owner ? { "X-Journal-Owner": owner } : {}),
      ...(!upload && data ? { "Content-Type": "application/json" } : {}),
    },
    body: data ? (upload ? data : JSON.stringify(data)) : undefined,
  });
  if (owner && owner !== expectedOwner) throw new HttpError(401);
  if (!res.ok) {
    if (res.status === 401 && owner) window.dispatchEvent(new Event("journal-session-ended"));
    const problem = await res.json().catch(() => null);
    throw new HttpError(res.status, problem?.code);
  }
  const text = await res.text();
  if (owner !== expectedOwner) throw new HttpError(401);
  if (method === "POST" && ["/login", "/register", "/logout"].includes(path)) {
    sessionChannel?.postMessage("changed");
  }
  return (text ? JSON.parse(text) : undefined) as T;
}

// ================= Capa Desktop (Tauri) =================
// Camino preferido: comandos Rust tipados (vala_*, Argon2id, migraciones
// en Rust). Si el núcleo Rust no está disponible (build sin comandos),
// se usa el fallback TS con plugin-sql y la misma lógica de desktopCore
// (PBKDF2). La decisión se toma una vez con vala_init para no ejecutar
// nunca una operación dos veces por dos caminos distintos.
// En Desktop NUNCA se hace fetch a /api/v1 ni a Spring/Neon/R2.

type SqlDb = LocalDb & { close?: () => Promise<void> };
let localDb: Promise<SqlDb> | undefined;
let rustProbe: Promise<boolean> | undefined;
let dataDirCache: string | undefined;
let displayUrlCache = new Map<string, string>();

async function invoke<T>(command: string, args?: Record<string, unknown>): Promise<T> {
  const { invoke: tauriInvoke } = await import("@tauri-apps/api/core");
  return tauriInvoke<T>(command, args);
}

async function rustAvailable(): Promise<boolean> {
  if (!rustProbe) {
    rustProbe = invoke<{ schema_version: number; data_dir: string }>("vala_init")
      .then((info) => {
        if (info?.data_dir) dataDirCache = info.data_dir;
        return true;
      })
      .catch(() => false);
  }
  return rustProbe;
}

async function desktopDatabase(): Promise<SqlDb> {
  if (!localDb) {
    localDb = (async () => {
      const { default: Database } = await import("@tauri-apps/plugin-sql");
      const db = (await Database.load("sqlite:vala.db")) as unknown as SqlDb;
      await db.execute("PRAGMA journal_mode=WAL");
      await db.execute("PRAGMA foreign_keys=ON");
      await core.runMigrations(db);
      // Purga de papelera vencida al arrancar (best-effort, no bloquea).
      try {
        const session = await core.me(db).catch(() => null);
        if (session) await core.purgeExpired(db, session.id);
      } catch { /* la papelera se purga en la próxima apertura */ }
      return db;
    })();
  }
  return localDb;
}

async function appDataDir(): Promise<string> {
  if (dataDirCache) return dataDirCache;
  if (await rustAvailable()) {
    try {
      const info = await invoke<{ data_dir: string }>("vala_app_info");
      if (info?.data_dir) { dataDirCache = info.data_dir; return dataDirCache; }
    } catch { /* fallback a plugin-fs */ }
  }
  const { appLocalDataDir } = await import("@tauri-apps/api/path");
  dataDirCache = await appLocalDataDir();
  return dataDirCache;
}

/** Convierte una referencia relativa (media/…) en URL usable por <img>/<audio>. */
export async function toDisplayUrl(relative: string): Promise<string> {
  const cached = displayUrlCache.get(relative);
  if (cached) return cached;
  const { convertFileSrc } = await import("@tauri-apps/api/core");
  const { join } = await import("@tauri-apps/api/path");
  const url = convertFileSrc(await join(await appDataDir(), relative));
  displayUrlCache.set(relative, url);
  return url;
}

/** Referencia guardada -> URL de visualización (recursivo). */
export async function toDisplay(content: unknown): Promise<unknown> {
  if (typeof content === "string") {
    const rel = relativeFromStoredUrl(content);
    if (rel) return toDisplayUrl(rel);
    return content;
  }
  if (Array.isArray(content)) return Promise.all(content.map(toDisplay));
  if (content && typeof content === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(content as Record<string, unknown>)) out[k] = await toDisplay(v);
    return out;
  }
  return content;
}

/** URL de visualización -> referencia relativa guardada (recursivo). */
export function toStored(content: unknown): unknown {
  if (typeof content === "string") {
    const rel = relativeFromStoredUrl(content);
    return rel ?? content;
  }
  if (Array.isArray(content)) return content.map(toStored);
  if (content && typeof content === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(content as Record<string, unknown>)) out[k] = toStored(v);
    return out;
  }
  return content;
}

async function displayBoard(board: { version: number; resetVersion?: number; content: Content; items: Item[] }): Promise<Board> {
  return {
    version: board.version,
    resetVersion: board.resetVersion,
    content: (await toDisplay(board.content)) as Content,
    items: await Promise.all(board.items.map(async (i) => ({ ...i, content: (await toDisplay(i.content)) as Content }))),
  };
}

// ---- Operaciones desktop: Rust primero, fallback TS después ----
async function desktopCall<T>(op: string, args: Record<string, unknown>, fallback: (db: SqlDb) => Promise<T>): Promise<T> {
  if (await rustAvailable()) {
    try {
      return await invoke<T>(`vala_${op}`, args);
    } catch (e) {
      // Comando aún no implementado en Rust: el error llega antes de
      // ejecutar nada, así que es seguro usar el fallback TS.
      const text = e instanceof Error ? e.message : String(e);
      if (/not found|unknown command|no command/i.test(text)) {
        const db = await desktopDatabase();
        try { return await fallback(db); } catch (err) { throw toHttpError(err); }
      }
      throw toHttpError(e);
    }
  }
  const db = await desktopDatabase();
  try {
    return await fallback(db);
  } catch (e) {
    throw toHttpError(e);
  }
}

const fail = (status: number): never => { throw new HttpError(status); };

async function desktopApi(path: string, method: string, body: any, owner: string): Promise<any> {
  const [rawPath, rawQuery] = path.split("?");
  const query = new URLSearchParams(rawQuery ?? "");
  const p = rawPath;
  const fail404 = () => fail(404);

  if (p === "/health" && method === "GET") return { ok: true, mode: "desktop", schemaVersion: SCHEMA_VERSION, appVersion: APP_VERSION };
  if (p === "/me" && method === "GET") {
    const me = await desktopCall<{ id: string } | null>("me", {}, (db) => core.me(db));
    if (!me) fail(401);
    return me;
  }
  if (p === "/register" && method === "POST") {
    const res = await desktopCall<{ id: string; recovery: string }>("register",
      { name: String(body?.name ?? ""), email: String(body?.email ?? ""), password: String(body?.password ?? "") },
      (db) => core.registerAccount(db, String(body?.name ?? ""), String(body?.email ?? ""), String(body?.password ?? "")));
    setOwner(res.id);
    try { localStorage.setItem("vala-session-owner", res.id); } catch { /* noop */ }
    return res;
  }
  if (p === "/login" && method === "POST") {
    const res = await desktopCall<{ id: string }>("login",
      { email: String(body?.email ?? ""), password: String(body?.password ?? "") },
      (db) => core.loginAccount(db, String(body?.email ?? ""), String(body?.password ?? "")));
    setOwner(res.id);
    try { localStorage.setItem("vala-session-owner", res.id); } catch { /* noop */ }
    return res;
  }
  if (p === "/recover" && method === "POST") {
    return desktopCall("recover",
      { email: String(body?.email ?? ""), password: String(body?.password ?? ""), code: String(body?.code ?? "") },
      (db) => core.recoverAccount(db, String(body?.email ?? ""), String(body?.password ?? ""), String(body?.code ?? "")));
  }
  if (p === "/change-password" && method === "POST") {
    if (!owner) fail(401);
    return desktopCall("change_password",
      { owner, currentPassword: String(body?.currentPassword ?? ""), newPassword: String(body?.newPassword ?? "") },
      (db) => core.changePassword(db, owner, String(body?.currentPassword ?? ""), String(body?.newPassword ?? "")));
  }
  if (p === "/logout" && method === "POST") {
    await desktopCall("logout", {}, (db) => core.logout(db));
    setOwner("");
    try { localStorage.removeItem("vala-session-owner"); } catch { /* noop */ }
    return undefined;
  }
  if (p === "/app-info" && method === "GET") {
    if (await rustAvailable()) return invoke("vala_app_info");
    const db = await desktopDatabase();
    return { app_version: APP_VERSION, schema_version: SCHEMA_VERSION, data_dir: await appDataDir() };
  }
  if (!owner || owner !== expectedOwner) fail(401);

  if (p === "/years" && method === "GET") {
    return desktopCall("years", { owner }, (db) => core.listYears(db, owner));
  }
  const yearMatch = p.match(/^\/years\/(\d+)$/);
  if (yearMatch) {
    const year = Number(yearMatch[1]);
    if (method === "POST") {
      await desktopCall("create_year", { owner, year }, (db) => core.createYear(db, owner, year));
      return undefined;
    }
    if (method === "GET") {
      const rows = await desktopCall("months", { owner, year }, (db) => core.listMonths(db, owner, year));
      return Promise.all(rows.map(async (r: any) => ({ ...r, content: (await toDisplay(r.content)) as Content })));
    }
  }
  if (p === "/trash" && method === "GET") {
    const rows = await desktopCall("trash", { owner }, (db) => core.listTrash(db, owner));
    return Promise.all(rows.map(async (r: any) => ({ ...r, content: (await toDisplay(r.content)) as Content })));
  }
  if (p === "/trash/empty" && method === "POST") {
    return desktopCall("empty_trash", { owner }, (db) => core.emptyTrash(db, owner));
  }
  if (p === "/trash/purge" && method === "POST") {
    return desktopCall("purge_expired", { owner }, (db) => core.purgeExpired(db, owner));
  }
  const trashItem = p.match(/^\/trash\/items\/([\w-]+)$/);
  if (trashItem) {
    if (method === "POST") {
      await desktopCall("restore_item", { owner, id: trashItem[1] }, (db) => core.restoreItem(db, owner, trashItem[1]));
      return undefined;
    }
    if (method === "DELETE") {
      const row = await (await desktopDatabase()).select<any[]>("SELECT content FROM items WHERE owner=? AND id=?", [owner, trashItem[1]]).catch(() => []);
      await desktopCall("delete_trash_item", { owner, id: trashItem[1] }, (db) => core.deleteTrashItem(db, owner, trashItem[1]));
      if (row.length) await cleanupMediaRefs(owner, [row[0].content]);
      return undefined;
    }
  }
  const trashBoard = p.match(/^\/trash\/boards\/(\d{1,4})\/(\d{1,2})$/);
  if (trashBoard) {
    const year = Number(trashBoard[1]), month = Number(trashBoard[2]);
    if (method === "POST") {
      await desktopCall("restore_board", { owner, year, month }, (db) => core.restoreBoard(db, owner, year, month));
      return undefined;
    }
    if (method === "DELETE") {
      await desktopCall("delete_trash_board", { owner, year, month }, (db) => core.deleteTrashBoard(db, owner, year, month));
      return undefined;
    }
  }
  if (p === "/storage" && method === "GET") return storageInfo(owner);
  if (p === "/media/orphans" && method === "GET") {
    if (await rustAvailable()) return invoke("vala_media_orphans", { owner });
    const db = await desktopDatabase();
    return core.mediaOrphans(db, owner);
  }
  if (p === "/media/cleanup" && method === "POST") {
    return cleanupOrphans(owner);
  }
  if (p === "/backup" && method === "POST") return createBackup(owner);
  if (p === "/restore" && method === "POST") return restoreBackup(owner);
  if (p === "/export" && method === "POST") return exportMemories(owner);
  if (p === "/import" && method === "POST") return importMemories(owner);
  if (p === "/open-data-dir" && method === "POST") {
    if (await rustAvailable()) return invoke("vala_open_data_dir");
    return { opened: false, dataDir: await appDataDir() };
  }

  const itemDelete = p.match(/^\/items\/([\w-]+)$/);
  if (itemDelete && method === "DELETE") {
    await desktopCall("delete_item", { owner, id: itemDelete[1] }, (db) => core.deleteItem(db, owner, itemDelete[1]));
    return undefined;
  }

  const boardMatch = p.match(/^\/boards\/(\d{1,4})\/(\d{1,2})(?:\/items\/([\w-]+))?(?:\/content)?$/);
  if (boardMatch) {
    const year = Number(boardMatch[1]), month = Number(boardMatch[2]), itemId = boardMatch[3];
    const isContent = p.endsWith("/content");
    if (month < 1 || month > 12) fail404();
    if (isContent && method === "DELETE") {
      const version = Number(query.get("version"));
      if (!Number.isInteger(version) || version < 0) fail(422);
      await desktopCall("clear_board", { owner, year, month, version },
        (db) => core.clearBoard(db, owner, year, month, version));
      return undefined;
    }
    if (itemId) {
      if (method === "PUT") {
        const stored = toStored(body?.content ?? {}) as Content;
        const version = await desktopCall<number>("save_item",
          { owner, year, month, id: itemId, kind: body?.kind ?? "entry", version: Number(body?.version ?? 0), resetVersion: body?.resetVersion ?? 0, content: stored },
          (db) => core.saveItem(db, owner, year, month, itemId, body?.kind ?? "entry", Number(body?.version ?? 0), body?.resetVersion, stored));
        return version;
      }
      if (method === "GET") {
        const item = await desktopCall("get_item", { owner, year, month, id: itemId },
          (db) => core.getItem(db, owner, year, month, itemId));
        return { ...item, content: (await toDisplay(item.content)) as Content };
      }
      if (method === "DELETE") {
        await desktopCall("delete_item", { owner, id: itemId }, (db) => core.deleteItem(db, owner, itemId));
        return undefined;
      }
    }
    if (method === "PUT") {
      const stored = toStored(body?.content ?? {}) as Content;
      return desktopCall<number>("edit_board",
        { owner, year, month, version: Number(body?.version ?? 0), resetVersion: body?.resetVersion ?? 0, content: stored },
        (db) => core.editBoard(db, owner, year, month, Number(body?.version ?? 0), body?.resetVersion, stored));
    }
    if (method === "DELETE") {
      await desktopCall("delete_board", { owner, year, month }, (db) => core.deleteBoard(db, owner, year, month));
      return undefined;
    }
    if (method === "GET") {
      const overview = query.get("overview") === "true";
      const raw = await desktopCall<any>("board", { owner, year, month, overview },
        (db) => core.getBoard(db, owner, year, month, overview));
      const board = {
        version: raw.version,
        resetVersion: raw.resetVersion ?? raw.reset_version ?? 0,
        content: raw.content,
        items: raw.items ?? [],
      };
      return displayBoard(board);
    }
  }
  return fail404();
}

/** Borra del disco los medios de un contenido eliminado definitivamente,
 *  solo si ya nadie los referencia. Best-effort: nunca rompe el borrado. */
async function cleanupMediaRefs(owner: string, contents: unknown[]): Promise<void> {
  try {
    const { mediaRefsIn } = await import("./desktopStore");
    const refs = new Set<string>();
    contents.forEach((c) => {
      try { mediaRefsIn(typeof c === "string" ? JSON.parse(c) : c, refs); } catch { /* contenido no JSON */ }
    });
    if (!refs.size) return;
    const db = await desktopDatabase();
    const { remove } = await import("@tauri-apps/plugin-fs");
    const { join } = await import("@tauri-apps/api/path");
    for (const rel of refs) {
      const freed = await core.deleteMediaRow(db, owner, rel);
      if (freed) {
        try { await remove(await join(await appDataDir(), rel)); } catch { /* ya no estaba */ }
        const thumb = rel.replace(/^media\//, "thumbs/").replace(/\.[^.]+$/, ".webp");
        try { await remove(await join(await appDataDir(), thumb)); } catch { /* sin miniatura */ }
      }
    }
  } catch { /* limpieza best-effort */ }
}

async function dirSizeBytes(dir: string): Promise<number> {
  try {
    const { readDir, stat } = await import("@tauri-apps/plugin-fs");
    let total = 0;
    const entries = await readDir(dir);
    for (const e of entries) {
      if (e.isDirectory) total += await dirSizeBytes(dir + "/" + e.name);
      else if (e.isFile) {
        try { total += (await stat(dir + "/" + e.name)).size ?? 0; } catch { /* noop */ }
      }
    }
    return total;
  } catch { return 0; }
}

async function storageInfo(owner: string): Promise<any> {
  if (await rustAvailable()) {
    const info = await invoke<any>("vala_storage_info", { owner });
    return {
      dataDir: info.data_dir ?? info.dataDir ?? "",
      schemaVersion: info.schema_version ?? info.schemaVersion ?? SCHEMA_VERSION,
      appVersion: info.app_version ?? info.appVersion ?? APP_VERSION,
      dbBytes: info.db_bytes ?? info.dbBytes ?? 0,
      mediaBytes: info.media_bytes ?? info.mediaBytes ?? 0,
      thumbsBytes: info.thumbs_bytes ?? info.thumbsBytes ?? 0,
      trashBytes: info.trash_bytes ?? info.trashBytes ?? 0,
      totalBytes: info.total_bytes ?? info.totalBytes ?? 0,
    };
  }
  const db = await desktopDatabase();
  const dir = await appDataDir();
  const { join } = await import("@tauri-apps/api/path");
  const { stat } = await import("@tauri-apps/plugin-fs");
  let dbBytes = 0;
  try { dbBytes = (await stat(await join(dir, "vala.db"))).size ?? 0; } catch { /* noop */ }
  try { dbBytes += (await stat(await join(dir, "vala.db-wal"))).size ?? 0; } catch { /* noop */ }
  const [mediaBytes, thumbsBytes] = await Promise.all([
    dirSizeBytes(await join(dir, "media")),
    dirSizeBytes(await join(dir, "thumbs")),
  ]);
  const info = await core.storageInfo(db, owner, { dbBytes, mediaBytes, thumbsBytes });
  return { ...info, dataDir: dir };
}

async function cleanupOrphans(owner: string): Promise<{ removed: number }> {
  if (await rustAvailable()) {
    const n = await invoke<number>("vala_media_cleanup", { owner });
    return { removed: n };
  }
  const db = await desktopDatabase();
  const orphans = await core.mediaOrphans(db, owner);
  const { remove } = await import("@tauri-apps/plugin-fs");
  const { join } = await import("@tauri-apps/api/path");
  const dir = await appDataDir();
  for (const o of orphans) {
    try { await remove(await join(dir, o.relative)); } catch { /* noop */ }
  }
  const removed = await core.mediaCleanup(db, owner, orphans.map((o) => o.relative));
  return { removed };
}

async function createBackup(owner: string): Promise<{ path: string; bytes: number }> {
  if (await rustAvailable()) {
    return invoke<{ path: string; bytes: number }>("vala_backup_create", { owner });
  }
  // Fallback TS: ZIP STORE con vala.db (tras checkpoint WAL) + media/ + thumbs/ + manifest.
  const db = await desktopDatabase();
  await db.execute("PRAGMA wal_checkpoint(TRUNCATE)").catch(() => undefined);
  const { readFile, readDir, writeFile, mkdir } = await import("@tauri-apps/plugin-fs");
  const { join } = await import("@tauri-apps/api/path");
  const { save } = await import("@tauri-apps/plugin-dialog");
  const dir = await appDataDir();
  const files: { path: string; data: Uint8Array }[] = [];
  const dbBytes = new Uint8Array(await readFile(await join(dir, "vala.db")));
  files.push({ path: "vala.db", data: dbBytes });
  const collect = async (sub: string) => {
    try {
      for (const e of await readDir(await join(dir, sub))) {
        if (e.isFile) files.push({ path: `${sub}/${e.name}`, data: new Uint8Array(await readFile(await join(dir, sub, e.name))) });
      }
    } catch { /* carpeta aún no existe */ }
  };
  await collect("media");
  await collect("thumbs");
  const manifest = {
    format: "vala-backup", format_version: 1, app_version: APP_VERSION,
    schema_version: SCHEMA_VERSION, created_at: new Date().toISOString(),
    files: await Promise.all(files.map(async (f) => ({
      path: f.path, sha256: await sha256Hex(f.data), size: f.data.length,
    }))),
  };
  files.push({ path: "manifest.json", data: new TextEncoder().encode(JSON.stringify(manifest, null, 2)) });
  const zip = zipStore(files);
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const dest = await save({ defaultPath: `vala-backup-${stamp}.vala`, filters: [{ name: "Copia de VALA", extensions: ["vala"] }] });
  if (!dest) throw new HttpError(422, "Copia cancelada.");
  const tmp = await join(dir, "backup.tmp.vala");
  await writeFile(tmp, zip);
  const { rename } = await import("@tauri-apps/plugin-fs");
  try { await rename(tmp, dest as string); } catch { await writeFile(dest as string, zip); }
  await mkdir(await join(dir, "backups"), { recursive: true }).catch(() => undefined);
  try { await writeFile(await join(dir, "backups", `vala-backup-${stamp}.vala`), zip); } catch { /* copia local opcional */ }
  await db.execute("INSERT OR REPLACE INTO settings(key,value) VALUES('last_backup',?)", [new Date().toISOString()]).catch(() => undefined);
  return { path: String(dest), bytes: zip.length };
}

async function restoreBackup(owner: string): Promise<{ restoredFiles: number; missingMedia: string[] }> {
  if (await rustAvailable()) {
    const res = await invoke<{ restored_files: number; missing_media: string[] }>("vala_backup_restore", { owner });
    return { restoredFiles: res.restored_files ?? 0, missingMedia: res.missing_media ?? [] };
  }
  const { open } = await import("@tauri-apps/plugin-dialog");
  const { readFile, writeFile, mkdir, remove } = await import("@tauri-apps/plugin-fs");
  const { join } = await import("@tauri-apps/api/path");
  const picked = await open({ multiple: false, filters: [{ name: "Copia de VALA", extensions: ["vala"] }] });
  if (!picked || Array.isArray(picked)) throw new HttpError(422, "Restauración cancelada.");
  const bytes = new Uint8Array(await readFile(picked as string));
  const entries = unzipStore(bytes);
  const manifestRaw = entries.get("manifest.json");
  if (!manifestRaw) throw new HttpError(422, "Copia inválida: falta el manifiesto.");
  const manifest = JSON.parse(new TextDecoder().decode(manifestRaw));
  if (manifest.format !== "vala-backup" || manifest.format_version !== 1) {
    throw new HttpError(422, "Copia inválida: formato no reconocido.");
  }
  for (const f of manifest.files as { path: string; sha256: string }[]) {
    const data = entries.get(f.path);
    if (!data) throw new HttpError(422, `Copia inválida: falta ${f.path}.`);
    if ((await sha256Hex(data)) !== f.sha256) throw new HttpError(422, `Copia inválida: ${f.path} está dañado.`);
  }
  const dir = await appDataDir();
  const db = await desktopDatabase();
  // Backup previo antes de tocar nada.
  await db.execute("PRAGMA wal_checkpoint(TRUNCATE)").catch(() => undefined);
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  await mkdir(await join(dir, "backups"), { recursive: true }).catch(() => undefined);
  const prevBackup = await join(dir, "backups", `pre-restore-${stamp}.vala.db`);
  try { await writeFile(prevBackup, new Uint8Array(await readFile(await join(dir, "vala.db")))); } catch { /* noop */ }
  try {
    await db.close?.();
    localDb = undefined;
    await writeFile(await join(dir, "vala.db"), entries.get("vala.db")!);
    for (const [path, data] of entries) {
      if (path.startsWith("media/") || path.startsWith("thumbs/")) {
        await mkdir(await join(dir, path.split("/")[0]), { recursive: true }).catch(() => undefined);
        await writeFile(await join(dir, path), data);
      }
    }
    const fresh = await desktopDatabase();
    await core.runMigrations(fresh);
    const missing: string[] = [];
    for (const f of manifest.files as { path: string }[]) {
      if ((f.path.startsWith("media/") || f.path.startsWith("thumbs/")) && !entries.has(f.path)) missing.push(f.path);
    }
    return { restoredFiles: entries.size, missingMedia: missing };
  } catch (e) {
    // Revertir con la copia previa.
    try {
      await writeFile(await join(dir, "vala.db"), new Uint8Array(await readFile(prevBackup)));
      localDb = undefined;
      await desktopDatabase();
    } catch { /* la copia previa queda en backups/ para hacerlo a mano */ }
    throw toHttpError(e);
  } finally {
    try { await remove(await join(dir, "vala.db-wal")); } catch { /* noop */ }
  }
}

async function exportMemories(owner: string): Promise<{ path: string; count: number }> {
  if (await rustAvailable()) {
    return invoke<{ path: string; count: number }>("vala_export_memories", { owner });
  }
  const db = await desktopDatabase();
  const data = await core.exportData(db, owner);
  const { save } = await import("@tauri-apps/plugin-dialog");
  const { writeFile } = await import("@tauri-apps/plugin-fs");
  const dest = await save({ defaultPath: `vala-recuerdos-${new Date().toISOString().slice(0, 10)}.json`, filters: [{ name: "Recuerdos de VALA", extensions: ["json"] }] });
  if (!dest) throw new HttpError(422, "Exportación cancelada.");
  await writeFile(dest as string, new TextEncoder().encode(JSON.stringify(data, null, 2)));
  return { path: String(dest), count: Number(data.count ?? 0) };
}

async function importMemories(owner: string): Promise<{ importedBoards: number; importedItems: number; skipped: number }> {
  if (await rustAvailable()) {
    const res = await invoke<{ imported_boards: number; imported_items: number; skipped: number }>("vala_import_memories", { owner });
    return { importedBoards: res.imported_boards ?? 0, importedItems: res.imported_items ?? 0, skipped: res.skipped ?? 0 };
  }
  const { open } = await import("@tauri-apps/plugin-dialog");
  const { readFile } = await import("@tauri-apps/plugin-fs");
  const picked = await open({ multiple: false, filters: [{ name: "Recuerdos de VALA", extensions: ["json"] }] });
  if (!picked || Array.isArray(picked)) throw new HttpError(422, "Importación cancelada.");
  const raw = await readFile(picked as string);
  if (raw.byteLength > 50 * 1024 * 1024) throw new HttpError(413, "El archivo o la cuota supera el límite.");
  let data: unknown;
  try { data = JSON.parse(new TextDecoder().decode(raw)); } catch { throw new HttpError(422, "Archivo de importación inválido."); }
  const db = await desktopDatabase();
  const res = await core.importData(db, owner, data);
  return { importedBoards: res.importedBoards, importedItems: res.importedItems, skipped: res.skipped };
}

// ---- Subida de medios (Desktop) ----
export async function upload(file: File, audio = false): Promise<string> {
  if (isDesktop()) {
    const ext = file.name.split(".").pop()?.toLowerCase() ?? "";
    if (file.size > MAX_MEDIA_BYTES) throw new HttpError(413);
    if (!mediaKind(ext, audio)) throw new HttpError(415);
    const head = new Uint8Array(await file.slice(0, 12).arrayBuffer());
    if (!signatureMatches(ext, head)) throw new HttpError(415);
    const bytes = new Uint8Array(await file.arrayBuffer());
    // Camino Rust: el núcleo valida, copia y registra.
    if (await rustAvailable()) {
      let binary = "";
      for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
      const res = await invoke<{ relative: string }>("vala_media_store", {
        owner: expectedOwner, fileName: file.name, audio, base64: btoa(binary),
      }).catch((e) => { throw toHttpError(e); });
      return toDisplayUrl(res.relative);
    }
    // Fallback TS: copia a app data + registro de metadatos.
    const { mkdir, writeFile } = await import("@tauri-apps/plugin-fs");
    const { join } = await import("@tauri-apps/api/path");
    const dir = await appDataDir();
    await mkdir(await join(dir, "media"), { recursive: true });
    const id = crypto.randomUUID();
    const relative = relativeMediaPath(id, ext);
    await writeFile(await join(dir, relative), bytes);
    const db = await desktopDatabase();
    let thumb: string | null = null;
    if (!audio && ["png", "jpg", "jpeg", "webp"].includes(ext)) {
      thumb = await makeThumbnail(file, id).catch(() => null);
    }
    await core.registerMedia(db, expectedOwner, relative, audio ? "audio" : "image",
      mimeForExt(ext), file.size, await sha256Hex(bytes), thumb);
    return toDisplayUrl(relative);
  }
  const form = new FormData();
  form.append("file", file);
  if (audio) {
    const player = document.createElement("audio");
    if (!player.canPlayType('audio/ogg; codecs="opus"') &&
        player.canPlayType('audio/mp4; codecs="mp4a.40.2"')) form.append("audioFormat", "aac");
  }
  return (await api("/media", "POST", form)).url as string;
}

/** Miniatura local 320px WebP con orientación EXIF (best-effort). */
async function makeThumbnail(file: File, id: string): Promise<string | null> {
  try {
    const bitmap = await createImageBitmap(file, { imageOrientation: "from-image", resizeWidth: 320, resizeHeight: 320, resizeQuality: "high" });
    const canvas = document.createElement("canvas");
    canvas.width = bitmap.width;
    canvas.height = bitmap.height;
    canvas.getContext("2d")?.drawImage(bitmap, 0, 0);
    bitmap.close();
    const blob: Blob | null = await new Promise((res) => canvas.toBlob(res, "image/webp", 0.8));
    if (!blob) return null;
    const { mkdir, writeFile } = await import("@tauri-apps/plugin-fs");
    const { join } = await import("@tauri-apps/api/path");
    const dir = await appDataDir();
    await mkdir(await join(dir, "thumbs"), { recursive: true });
    const relative = `thumbs/${id}.webp`;
    await writeFile(await join(dir, relative), new Uint8Array(await blob.arrayBuffer()));
    return relative;
  } catch { return null; }
}

export const localDate = () =>
  new Intl.DateTimeFormat("sv-SE", { timeZone: "America/Bogota" }).format(
    new Date(),
  );

// ================= Borradores =================
// Web: Dexie (IndexedDB). Desktop: SQLite vía comandos Rust o núcleo TS.
// La interfaz que usan Compose/Drafts/Month es la misma en ambos casos.
export type Draft = {
  field?: MonthField;
  original?: Content[MonthField];
  resetVersion?: number;
  key: string;
  user: string;
  path: string;
  kind?: Kind;
  version: number;
  content: Content;
  token: string;
};

class NotebookDexie extends Dexie {
  drafts!: Table<Draft, string>;
  constructor() {
    super("entre-dias-drafts");
    this.version(1).stores({ drafts: "key,user" });
  }
}

interface DraftStore {
  get(key: string): Promise<Draft | undefined>;
  put(d: Draft): Promise<void>;
  delete(key: string): Promise<void>;
  update(key: string, patch: Partial<Draft>): Promise<void>;
  where(field: string): {
    equals(value: string): {
      toArray(): Promise<Draft[]>;
      primaryKeys(): Promise<string[]>;
      filter(fn: (d: Draft) => boolean): { delete(): Promise<void>; toArray(): Promise<Draft[]> };
    };
  };
  transaction(mode: string, table: unknown, fn: () => Promise<void>): Promise<void>;
}

class DesktopDraftStore implements DraftStore {
  private async list(user: string): Promise<Draft[]> {
    if (await rustAvailable()) {
      const rows = await invoke<any[]>("vala_draft_list", { user });
      return rows.map((r) => ({
        key: r.key, user: r.user, path: r.path, kind: r.kind ?? undefined,
        field: r.field ?? undefined, original: r.original,
        resetVersion: r.resetVersion ?? r.reset_version ?? 0,
        version: r.version, content: r.content, token: r.token,
      }));
    }
    const db = await desktopDatabase();
    return core.draftList(db, user) as unknown as Draft[];
  }
  async get(key: string): Promise<Draft | undefined> {
    if (await rustAvailable()) {
      const r = await invoke<any | null>("vala_draft_get", { key });
      if (!r) return undefined;
      return {
        key: r.key, user: r.user, path: r.path, kind: r.kind ?? undefined,
        field: r.field ?? undefined, original: r.original,
        resetVersion: r.resetVersion ?? r.reset_version ?? 0,
        version: r.version, content: r.content, token: r.token,
      };
    }
    const db = await desktopDatabase();
    const d = await core.draftGet(db, key);
    return (d ?? undefined) as unknown as Draft | undefined;
  }
  async put(d: Draft): Promise<void> {
    if (await rustAvailable()) {
      await invoke("vala_draft_put", { draft: d });
      return;
    }
    const db = await desktopDatabase();
    await core.draftPut(db, d as unknown as core.DraftRow);
  }
  async delete(key: string): Promise<void> {
    if (await rustAvailable()) { await invoke("vala_draft_delete", { key }); return; }
    const db = await desktopDatabase();
    await core.draftDelete(db, key);
  }
  async update(key: string, patch: Partial<Draft>): Promise<void> {
    const current = await this.get(key);
    if (!current) return;
    await this.put({ ...current, ...patch });
  }
  where(field: string) {
    const self = this;
    return {
      equals(value: string) {
        const load = async () => (field === "user" ? self.list(value) : []);
        return {
          toArray: load,
          primaryKeys: async () => (await load()).map((d) => d.key),
          filter(fn: (d: Draft) => boolean) {
            return {
              delete: async () => {
                const rows = (await load()).filter(fn);
                for (const r of rows) await self.delete(r.key);
              },
              toArray: async () => (await load()).filter(fn),
            };
          },
        };
      },
    };
  }
  async transaction(_mode: string, _table: unknown, fn: () => Promise<void>): Promise<void> {
    // En Desktop no hay BroadcastChannel ni locks entre pestañas: la
    // serialización propia (serial()) es la única fuente de orden.
    return serial(fn);
  }
}

const dexieNotebook = new NotebookDexie();
const desktopDraftStore = new DesktopDraftStore();
export const notebook: {
  drafts: DraftStore | Table<Draft, string>;
  transaction: (mode: string, table: unknown, fn: () => Promise<void>) => Promise<void>;
} = isDesktop()
  ? { drafts: desktopDraftStore, transaction: (...a: [string, unknown, () => Promise<void>]) => desktopDraftStore.transaction(...a) }
  : { drafts: dexieNotebook.drafts, transaction: (mode: string, table: unknown, fn: () => Promise<void>) => (dexieNotebook as Dexie).transaction(mode as never, table as never, fn as never) as Promise<void> };

let pending: Promise<unknown> = Promise.resolve();
export function serial<T>(fn: () => Promise<T>): Promise<T> {
  const task = pending.then(fn, fn);
  pending = task.catch(() => {});
  return task;
}

const draftLocks = new Map<string, Promise<unknown>>();
export async function sendDraft(key: string, user: string) {
  // Una cadena por borrador evita escrituras simultáneas del mismo elemento.
  // No envolver sendDraft() en serial(): su transacción local ya usa esa cola,
  // y anidarla en escritorio hace que la promesa espere por sí misma.
  const prev = draftLocks.get(key) ?? Promise.resolve();
  const task = prev.then(() => sendDraftInner(key, user), () => sendDraftInner(key, user));
  draftLocks.set(key, task.catch(() => {}));
  return task;
}

async function sendDraftInner(key: string, user: string) {
  {
    const d = await notebook.drafts.get(key) as Draft | undefined;
    if (!d || d.user !== user) return;
    if (user !== expectedOwner) throw new HttpError(401);
    let version: number;
    try {
      if (d.field) {
        const board = await api<Board>(d.path, "GET", undefined, user);
        if ((board.resetVersion ?? 0) !== (d.resetVersion ?? 0)) throw new HttpError(409);
        const value = d.content[d.field];
        if (sameContent(board.content[d.field], value)) version = board.version;
        else {
          if (board.version !== d.version && !sameContent(board.content[d.field], d.original)) throw new HttpError(409);
          version = await api(d.path, "PUT", {
            version: board.version, resetVersion: d.resetVersion, content: { ...board.content, [d.field]: value },
          }, user);
        }
      } else version = await api(d.path, "PUT", d, user);
    } catch (e) {
      if (!(e instanceof HttpError) || e.status !== 409) throw e;
      const boardPath = d.path.split("/items/")[0],
        board: Board = await api(boardPath, "GET", undefined, user);
      const current = d.kind
        ? board.items.find((i) => d.path.endsWith("/" + i.id))
        : board;
      if (!current || (board.resetVersion ?? 0) !== (d.resetVersion ?? 0)
          || (d.field ? !sameContent(board.content[d.field], d.content[d.field])
                      : !sameContent(current.content, d.content))) throw e;
      version = current.version;
    }
    await notebook.transaction("rw", notebook.drafts, async () => {
      const latest = await notebook.drafts.get(key) as Draft | undefined;
      if (latest?.token === d.token) await notebook.drafts.delete(key);
      else if (latest) await notebook.drafts.update(key, { version, original: d.field ? d.content[d.field] : undefined });
    });
    return version;
  }
}
function sameContent(a: unknown, b: unknown) {
  return JSON.stringify(sort(a)) === JSON.stringify(sort(b));
}
export async function flush(user: string) {
  const failures = await Promise.allSettled(
    (await notebook.drafts.where("user").equals(user).primaryKeys()).map((k) =>
      sendDraft(k, user),
    ),
  );
  const failed = failures.find((f) => f.status === "rejected");
  if (failed?.status === "rejected") throw failed.reason;
}
function sort(value: any): any {
  return Array.isArray(value)
    ? value.map(sort)
    : value && typeof value === "object"
      ? Object.fromEntries(
          Object.keys(value)
            .sort()
            .map((k) => [k, sort(value[k])]),
        )
      : value;
}
export { formatBytes };
