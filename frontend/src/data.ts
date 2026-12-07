import Dexie, { type Table } from "dexie";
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
  constructor(public status: number, code?: string) {
    super(
      ({
        AUDIO_PROCESSING_BUSY: "Hay otras canciones procesándose. Inténtalo en unos segundos.",
        AUDIO_PROCESSING_TIMEOUT: "La optimización del audio tardó demasiado. Intenta con un archivo más corto.",
        AUDIO_PROCESSING_UNAVAILABLE: "La optimización del audio no está disponible en este momento.",
        AUDIO_PROCESSING_FAILED: "No se pudo procesar este audio. Comprueba que el archivo se reproduce correctamente.",
      } as Record<string,string>)[code ?? ""] ||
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
export let expectedOwner = "";
export const sessionChannel = typeof BroadcastChannel === "undefined"
  ? null : new BroadcastChannel("entre-dias-session");
export function setOwner(id: string) {
  expectedOwner = id;
}
export async function api<T = any>(
  path: string,
  method = "GET",
  data?: unknown,
  owner = expectedOwner,
  signal?: AbortSignal,
): Promise<T> {
  if ("__TAURI_INTERNALS__" in window) return desktopApi(path, method, data, owner) as Promise<T>;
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
let localDb: Promise<import("@tauri-apps/plugin-sql").default> | undefined;
async function desktopDatabase() {
  if (!localDb) localDb = import("@tauri-apps/plugin-sql").then(async ({ default: Database }) => {
    const db = await Database.load("sqlite:vala.db");
    await db.execute("PRAGMA journal_mode=WAL");
    await db.execute("PRAGMA foreign_keys=ON");
    await db.execute("CREATE TABLE IF NOT EXISTS schema_migrations(version INTEGER PRIMARY KEY)");
    await db.execute("CREATE TABLE IF NOT EXISTS accounts(id TEXT PRIMARY KEY,email TEXT UNIQUE NOT NULL,password_hash TEXT NOT NULL,created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP)");
    await db.execute("CREATE TABLE IF NOT EXISTS years(year INTEGER PRIMARY KEY)");
    await db.execute("CREATE TABLE IF NOT EXISTS boards(year INTEGER NOT NULL,month INTEGER NOT NULL,version INTEGER NOT NULL DEFAULT 0,reset_version INTEGER NOT NULL DEFAULT 0,content TEXT NOT NULL DEFAULT '{}',PRIMARY KEY(year,month))");
    await db.execute("CREATE TABLE IF NOT EXISTS items(id TEXT PRIMARY KEY,year INTEGER NOT NULL,month INTEGER NOT NULL,kind TEXT NOT NULL,version INTEGER NOT NULL,content TEXT NOT NULL,created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,FOREIGN KEY(year,month) REFERENCES boards(year,month) ON DELETE CASCADE)");
    await db.execute("CREATE TABLE IF NOT EXISTS trash(id TEXT PRIMARY KEY,year INTEGER NOT NULL,month INTEGER NOT NULL,kind TEXT,content TEXT NOT NULL,deleted_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP)");
    await db.execute("CREATE TABLE IF NOT EXISTS settings(key TEXT PRIMARY KEY,value TEXT NOT NULL)");
    await db.execute("INSERT OR IGNORE INTO schema_migrations VALUES(1)");
    return db;
  });
  return localDb;
}
async function desktopApi(path: string, method: string, body: any, owner: string) {
  const db = await desktopDatabase();
  const fail = (status: number): never => { throw new HttpError(status); };
  if (path === "/me" && method === "GET") return owner ? { id: owner } : fail(401);
  if (path === "/register" && method === "POST") {
    const email = String(body?.email ?? "").trim().toLowerCase();
    const password = String(body?.password ?? "");
    if (!email || password.length < 10) return fail(422);
    const accounts = await db.select<any[]>("SELECT id FROM accounts LIMIT 1");
    if (accounts.length) return fail(409);
    const id = crypto.randomUUID();
    const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(password + id));
    const hash = Array.from(new Uint8Array(digest), x => x.toString(16).padStart(2,"0")).join("");
    await db.execute("INSERT INTO accounts(id,email,password_hash) VALUES(?,?,?)", [id,email,hash]);
    setOwner(id);
    return {id,recovery:crypto.randomUUID()+crypto.randomUUID()};
  }
  if (path === "/login" && method === "POST") {
    const rows = await db.select<any[]>("SELECT id,password_hash FROM accounts WHERE email=?", [String(body?.email ?? "").trim().toLowerCase()]);
    if (!rows.length) return fail(401);
    const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(String(body?.password ?? "") + rows[0].id));
    const hash = Array.from(new Uint8Array(digest), x => x.toString(16).padStart(2,"0")).join("");
    if (hash !== rows[0].password_hash) return fail(401);
    setOwner(rows[0].id);
    return {id:rows[0].id};
  }
  if (path === "/logout" && method === "POST") { setOwner(""); return undefined; }
  if (!owner || owner !== expectedOwner) return fail(401);
  if (path === "/years" && method === "GET") return (await db.select<any[]>("SELECT year FROM years ORDER BY year DESC")).map(x=>x.year);
  const yearMatch = path.match(/^\/years\/(\d+)$/);
  if (yearMatch) {
    const year = Number(yearMatch[1]);
    if (method === "POST") { await db.execute("INSERT OR IGNORE INTO years(year) VALUES(?)",[year]); return undefined; }
    if (method === "GET") return await db.select<any[]>("SELECT b.month,b.content FROM boards b WHERE year=? ORDER BY month",[year]);
  }
  const boardMatch = path.match(/^\/boards\/(\d{1,4})\/(\d{1,2})(?:\/items\/([\w-]+))?(?:\/content)?$/);
  if (boardMatch) {
    const year=Number(boardMatch[1]), month=Number(boardMatch[2]), itemId=boardMatch[3];
    if(month<1||month>12) return fail(404);
    await db.execute("INSERT OR IGNORE INTO boards(year,month) VALUES(?,?)",[year,month]);
    if (itemId) {
      if(method==="PUT") { await db.execute("INSERT INTO items(id,year,month,kind,version,content) VALUES(?,?,?,?,0,?) ON CONFLICT(id) DO UPDATE SET version=items.version+1,content=excluded.content",[itemId,year,month,body?.kind??"entry",JSON.stringify(body?.content??{})]); return 1; }
      if(method==="GET") {const rows=await db.select<any[]>("SELECT id,kind,version,content FROM items WHERE id=? AND year=? AND month=?",[itemId,year,month]); return rows.length?{...rows[0],content:JSON.parse(rows[0].content)}:fail(404);}
      if(method==="DELETE"){await db.execute("DELETE FROM items WHERE id=? AND year=? AND month=?",[itemId,year,month]);return undefined;}
    }
    const rows=await db.select<any[]>("SELECT version,reset_version,content FROM boards WHERE year=? AND month=?",[year,month]);
    const items=await db.select<any[]>("SELECT id,kind,version,content FROM items WHERE year=? AND month=? ORDER BY created_at",[year,month]);
    if(method==="PUT") { await db.execute("UPDATE boards SET content=?,version=version+1 WHERE year=? AND month=?",[JSON.stringify(body?.content??{}),year,month]); return Number(rows[0].version)+1; }
    return {version:rows[0].version,resetVersion:rows[0].reset_version,content:JSON.parse(rows[0].content),items:items.map(x=>({...x,content:JSON.parse(x.content)}))};
  }
  return fail(404);
}
export async function upload(file: File, audio = false) {
  if ("__TAURI_INTERNALS__" in window) {
    const { appLocalDataDir, join } = await import("@tauri-apps/api/path");
    const { convertFileSrc } = await import("@tauri-apps/api/core");
    const { mkdir, writeFile } = await import("@tauri-apps/plugin-fs");
    const dir=await join(await appLocalDataDir(),"media"); await mkdir(dir,{recursive:true});
    if(file.size>25*1024*1024) throw new HttpError(413);
    const ext=file.name.split(".").pop()?.toLowerCase()??"";
    if(audio?!["mp3","m4a","aac","ogg","opus","wav","flac"].includes(ext):!["png","jpg","jpeg","webp","gif"].includes(ext)) throw new HttpError(415);
    const name=crypto.randomUUID()+"."+ext; await writeFile(await join(dir,name),new Uint8Array(await file.arrayBuffer()));
    return convertFileSrc(await join(dir,name));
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
export const localDate = () =>
  new Intl.DateTimeFormat("sv-SE", { timeZone: "America/Bogota" }).format(
    new Date(),
  );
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
class Notebook extends Dexie {
  drafts!: Table<Draft, string>;
  constructor() {
    super("entre-dias-drafts");
    this.version(1).stores({ drafts: "key,user" });
  }
}
export const notebook = new Notebook();
let pending: Promise<unknown> = Promise.resolve();
export function serial<T>(fn: () => Promise<T>): Promise<T> {
  const task = pending.then(fn, fn);
  pending = task.catch(() => {});
  return task;
}
export async function sendDraft(key: string, user: string) {
  return navigator.locks.request("entre-dias:" + key, async () => {
    const d = await notebook.drafts.get(key);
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
            version: board.version, resetVersion: d.resetVersion, content: {...board.content, [d.field]: value},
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
      const latest = await notebook.drafts.get(key);
      if (latest?.token === d.token) await notebook.drafts.delete(key);
      else if (latest) await notebook.drafts.update(key, { version, original: d.field ? d.content[d.field] : undefined });
    });
    return version;
  });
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
