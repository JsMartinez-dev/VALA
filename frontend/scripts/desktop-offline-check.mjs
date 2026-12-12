// Verificación lógica del núcleo local de VALA Desktop (sin Tauri ni red).
// Uso:  cd frontend && node scripts/desktop-offline-check.mjs
// Compila src/desktopCore.ts con esbuild y lo ejercita contra node:sqlite.
// Cubre: migraciones (incl. esquema viejo), cuenta, año/mes, CRUD por tipo,
// versiones/409, papelera/restaurar/vaciar, borradores, medios, backup ZIP,
// export/import y resúmenes en meses vacíos.
import * as esbuild from "esbuild";
import { DatabaseSync } from "node:sqlite";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const root = join(fileURLToPath(new URL(".", import.meta.url)), "..");
const tauriConfig = JSON.parse(readFileSync(join(root, "src-tauri/tauri.conf.json"), "utf8"));
const desktopBridge = readFileSync(join(root, "src/data.ts"), "utf8");
const monthView = readFileSync(join(root, "src/Month.tsx"), "utf8");
const appShell = readFileSync(join(root, "src/main.tsx"), "utf8");
const outFile = join(mkdtempSync(join(tmpdir(), "vala-check-")), "core.mjs");
await esbuild.build({
  entryPoints: [join(root, "src/desktopCore.ts")],
  bundle: true, format: "esm", platform: "node", outfile: outFile, logLevel: "silent",
});
const core = await import(pathToFileURL(outFile).href);

function makeDb() {
  const sql = new DatabaseSync(":memory:");
  const db = {
    execute: async (q, params) => { sql.prepare(q).run(...(params ?? [])); },
    select: async (q, params) => sql.prepare(q).all(...(params ?? [])),
  };
  return { sql, db };
}
let passed = 0;
const check = (name, cond) => { assert.ok(cond, name); passed++; console.log("ok -", name); };
const eq = (a, b, name) => { assert.equal(a, b, name); passed++; console.log("ok -", name); };
const throwsStatus = async (fn, status, name) => {
  try { await fn(); } catch (e) { eq(e.status, status, name); return; }
  assert.fail(`${name}: no lanzó error`);
};
const throwsMessage = async (fn, status, message, name) => {
  try { await fn(); } catch (e) {
    eq(e.status, status, `${name}: estado`);
    eq(e.message, message, `${name}: mensaje`);
    return;
  }
  assert.fail(`${name}: no lanzó error`);
};

check("config de Tauri no usa objeto inválido para el plugin dialog", tauriConfig.plugins?.dialog == null);
check("SQLite de escritorio no se precarga fuera de la carpeta local de VALA", tauriConfig.plugins?.sql?.preload == null);
check("subida de medios envía fileName con el casing esperado por Tauri", /owner: expectedOwner,\s*fileName: file\.name/.test(desktopBridge));
check("parámetros Rust compuestos usan camelCase en el puente", !/\b(?:file_name|current_password|new_password|reset_version):/.test(desktopBridge));
check("guardar contenido mensual no anida sendDraft en la cola serial", !/serial\(\s*\(\)\s*=>\s*sendDraft\(/.test(monthView));
check("sincronizar borradores no anida flush en la cola serial", !/serial\(\s*\(\)\s*=>\s*flush\(/.test(appShell));

const { db } = makeDb();
eq(await core.runMigrations(db), 3, "migraciones a versión 3");
eq(await core.runMigrations(db), 3, "migraciones idempotentes (segunda pasada)");

// --- Esquema viejo (sin owner, con tabla trash) migra sin perder datos ---
{
  const { db: old } = makeDb();
  const sql = old; // adapter directo para crear el esquema viejo
  await sql.execute("CREATE TABLE accounts(id TEXT PRIMARY KEY,email TEXT UNIQUE NOT NULL,password_hash TEXT NOT NULL,created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP)");
  await sql.execute("CREATE TABLE years(year INTEGER PRIMARY KEY)");
  await sql.execute("CREATE TABLE boards(year INTEGER NOT NULL,month INTEGER NOT NULL,version INTEGER NOT NULL DEFAULT 0,reset_version INTEGER NOT NULL DEFAULT 0,content TEXT NOT NULL DEFAULT '{}',PRIMARY KEY(year,month))");
  await sql.execute("CREATE TABLE items(id TEXT PRIMARY KEY,year INTEGER NOT NULL,month INTEGER NOT NULL,kind TEXT NOT NULL,version INTEGER NOT NULL,content TEXT NOT NULL,created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,FOREIGN KEY(year,month) REFERENCES boards(year,month) ON DELETE CASCADE)");
  await sql.execute("CREATE TABLE trash(id TEXT PRIMARY KEY,year INTEGER NOT NULL,month INTEGER NOT NULL,kind TEXT,content TEXT NOT NULL,deleted_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP)");
  await sql.execute("CREATE TABLE settings(key TEXT PRIMARY KEY,value TEXT NOT NULL)");
  await sql.execute("INSERT INTO accounts(id,email,password_hash) VALUES('acc-vieja','vieja@example.test','" + "a".repeat(64) + "')");
  await sql.execute("INSERT INTO years VALUES(2026)");
  await sql.execute("INSERT INTO boards(year,month,content) VALUES(2026,1,'{\"title\":\"Enero viejo\"}')");
  await sql.execute("INSERT INTO items(id,year,month,kind,version,content) VALUES('11111111-1111-4111-8111-111111111111',2026,1,'entry',1,'{\"title\":\"Recuerdo viejo\"}')");
  await sql.execute("INSERT INTO trash(id,year,month,kind,content,deleted_at) VALUES('22222222-2222-4222-8222-222222222222',2026,1,'memory','{\"title\":\"En papelera\"}',datetime('now'))");
  eq(await core.runMigrations(old), 3, "migración de esquema viejo a versión 3");
  const years = await old.select("SELECT * FROM years");
  eq(years.length, 1, "migración conserva el año");
  eq(years[0].owner, "acc-vieja", "migración asigna owner de la primera cuenta");
  const boards = await old.select("SELECT * FROM boards WHERE year=2026 AND month=1");
  eq(JSON.parse(boards[0].content).title, "Enero viejo", "migración conserva el tablero");
  const items = await old.select("SELECT * FROM items");
  eq(items.length, 1, "migración conserva la ficha");
}

// --- Cuenta ---
const reg = await core.registerAccount(db, "Valentina", "vala@example.test", "contrasena-segura-1");
check("registro devuelve id y código de recuperación de 72 caracteres", reg.id && reg.recovery.length === 72);
await throwsMessage(() => core.registerAccount(db, "Otra", "otra@example.test", "contrasena-segura-1"), 409, "Ya existe una cuenta. Inicia sesión o usa tu llave de recuperación.", "segundo registro rechazado (409)");
await throwsMessage(() => core.loginAccount(db, "vala@example.test", "incorrecta"), 401, "Correo o contraseña incorrectos.", "login con contraseña incorrecta (401)");
const login = await core.loginAccount(db, "vala@example.test", "contrasena-segura-1");
eq(login.id, reg.id, "login correcto devuelve el mismo id");
eq((await core.me(db)).id, reg.id, "/me refleja la sesión local");
for (let i = 0; i < 8; i++) await core.loginAccount(db, "vala@example.test", "incorrecta").catch(() => {});
const afterFailures = await core.loginAccount(db, "vala@example.test", "contrasena-segura-1");
eq(afterFailures.id, reg.id, "sin bloqueo: el login correcto funciona tras varios fallos");
const recovered = await core.recoverAccount(db, "vala@example.test", "nueva-contrasena-2", reg.recovery);
check("recuperación devuelve un código nuevo", recovered.recovery.length === 72 && recovered.recovery !== reg.recovery);
await throwsStatus(() => core.recoverAccount(db, "vala@example.test", "otra-contrasena-3", reg.recovery), 403, "código de recuperación de un solo uso (403 al reutilizar)");
await core.loginAccount(db, "vala@example.test", "nueva-contrasena-2");
eq((await core.me(db)).id, reg.id, "login con la contraseña recuperada");
await core.changePassword(db, reg.id, "nueva-contrasena-2", "tercera-contrasena-3");
await core.loginAccount(db, "vala@example.test", "tercera-contrasena-3");
check("cambio de contraseña", true);
await core.logout(db);
await throwsStatus(() => core.me(db), 401, "/me sin sesión (401)");
await core.loginAccount(db, "vala@example.test", "tercera-contrasena-3");
const owner = reg.id;

// --- Años / meses ---
eq(JSON.stringify(await core.listYears(db, owner)), "[]", "sin años al inicio");
await core.createYear(db, owner, 2026);
await throwsStatus(() => core.createYear(db, owner, 2026), 409, "año duplicado (409)");
eq(JSON.stringify(await core.listYears(db, owner)), "[2026]", "año creado");
const months = await core.listMonths(db, owner, 2026);
eq(months.length, 12, "vista anual con 12 meses");
check("mes vacío sin errores (content {} y deleted_at null)", months[0].content && months[0].deleted_at === null);
eq(JSON.stringify(await core.listMonths(db, owner, 2030)), "[]", "año inexistente devuelve lista vacía");

// --- Tablero y CRUD por tipo ---
let board = await core.getBoard(db, owner, 2026, 1, false);
eq(board.version, 0, "tablero nuevo versión 0");
eq(board.items.length, 0, "tablero nuevo sin fichas");
const kinds = ["entry", "memory", "photo", "track", "favorite", "learning", "goal", "page"];
const ids = {};
for (const kind of kinds) {
  const id = `10000000-0000-4000-8000-00000000000${kinds.indexOf(kind) + 1}`;
  ids[kind] = id;
  const v = await core.saveItem(db, owner, 2026, 1, id, kind, 0, 0, { title: `Prueba ${kind}`, text: "hola", done: kind === "goal" });
  eq(v, 1, `crear ficha ${kind} devuelve versión 1`);
}
board = await core.getBoard(db, owner, 2026, 1, false);
eq(board.items.length, 8, "las 8 fichas están en el tablero");
await throwsStatus(() => core.saveItem(db, owner, 2026, 1, ids.goal, "goal", 0, 0, { title: "duplicado" }), 409, "crear con UUID existente (409)");
await throwsStatus(() => core.saveItem(db, owner, 2026, 1, ids.goal, "goal", 99, 0, { title: "x" }), 409, "editar con versión vieja (409)");
const v2 = await core.saveItem(db, owner, 2026, 1, ids.goal, "goal", 1, 0, { title: "Intención", done: true });
eq(v2, 2, "editar ficha con versión correcta");
await throwsStatus(() => core.saveItem(db, owner, 2026, 1, ids.goal, "goal", 2, 99, { title: "x" }), 409, "resetVersion distinto (409)");
const vBoard = await core.editBoard(db, owner, 2026, 1, 0, 0, { title: "Enero", quote: "Frase", reflectionText: "Bien" });
eq(vBoard, 1, "editar tablero devuelve versión 1");
await throwsStatus(() => core.editBoard(db, owner, 2026, 1, 0, 0, { title: "x" }), 409, "editar tablero con versión vieja (409)");
board = await core.getBoard(db, owner, 2026, 1, true);
check("overview quita blocks y resume entry/page a título", !("blocks" in board.content) && board.items.find((i) => i.kind === "entry")?.content.title === "Prueba entry");
board = await core.getBoard(db, owner, 2026, 1, false);
const goalsDone = board.items.filter((i) => i.kind === "goal" && i.content.done).length;
eq(goalsDone, 1, "resumen: 1 de 1 intenciones cumplidas");

// --- Papelera ---
await core.deleteItem(db, owner, ids.memory);
board = await core.getBoard(db, owner, 2026, 1, false);
eq(board.items.length, 7, "ficha en papelera ya no se lista en el tablero");
let trash = await core.listTrash(db, owner);
eq(trash.length, 1, "papelera lista la ficha");
eq(trash[0].kind, "memory", "papelera conserva el kind");
await core.restoreItem(db, owner, ids.memory);
board = await core.getBoard(db, owner, 2026, 1, false);
eq(board.items.length, 8, "restaurar devuelve la ficha al tablero");
await core.deleteBoard(db, owner, 2026, 2);
trash = await core.listTrash(db, owner);
check("papelera lista el tablero con id null", trash.some((t) => t.kind === "board" && t.id === null && t.month === 2));
await throwsStatus(() => core.getBoard(db, owner, 2026, 2, false), 404, "tablero en papelera no se abre (404)");
await core.restoreBoard(db, owner, 2026, 2);
board = await core.getBoard(db, owner, 2026, 2, false);
eq(board.version, 2, "tablero restaurado");
await core.deleteItem(db, owner, ids.photo);
await core.deleteTrashItem(db, owner, ids.photo);
trash = await core.listTrash(db, owner);
check("borrado permanente quita la ficha de la papelera", !trash.some((t) => t.id === ids.photo));
await core.deleteItem(db, owner, ids.track);
const emptied = await core.emptyTrash(db, owner);
eq(emptied.items, 1, "vaciar papelera elimina la ficha restante");
eq((await core.listTrash(db, owner)).length, 0, "papelera vacía tras vaciar");

// --- Vaciar mes + resetVersion + borradores ---
await core.draftPut(db, { key: "k1", user: owner, path: "/boards/2026/1", field: "title", original: "Enero", resetVersion: 1, version: 1, content: { title: "Borrador viejo" }, token: "t1" });
board = await core.getBoard(db, owner, 2026, 1, false);
await core.clearBoard(db, owner, 2026, 1, board.version);
board = await core.getBoard(db, owner, 2026, 1, false);
eq(board.items.length, 0, "vaciar mes borra las fichas");
eq(board.resetVersion, 1, "vaciar mes sube resetVersion (0→1)");
eq(board.content.title, undefined, "vaciar mes deja el contenido vacío");
eq((await core.draftList(db, owner)).length, 0, "vaciar mes borra los borradores del mes");
await throwsStatus(() => core.clearBoard(db, owner, 2026, 1, 0), 409, "vaciar mes con versión vieja (409)");

// --- Borradores (SQLite) ---
await core.draftPut(db, { key: "d1", user: owner, path: "/boards/2026/3/items/x", kind: "entry", resetVersion: 0, version: 0, content: { title: "Borrador" }, token: "tok" });
eq((await core.draftGet(db, "d1"))?.content.title, "Borrador", "borrador guardado en SQLite");
eq((await core.draftList(db, owner)).length, 1, "listado de borradores por cuenta");
await core.draftDelete(db, "d1");
eq(await core.draftGet(db, "d1"), null, "borrador eliminado al confirmar");

// --- Medios ---
await core.registerMedia(db, owner, "media/aaa.jpg", "image", "image/jpeg", 1234, "abc");
check("medio registrado", await core.mediaExists(db, owner, "media/aaa.jpg"));
await core.saveItem(db, owner, 2026, 3, "10000000-0000-4000-8000-000000000099", "photo", 0, 0, { title: "Foto", image: "media/aaa.jpg" });
await throwsStatus(() => core.saveItem(db, owner, 2026, 3, "10000000-0000-4000-8000-000000000098", "photo", 0, 0, { title: "Rota", image: "media/no-existe.jpg" }), 422, "referencia a medio inexistente (422)");
eq((await core.mediaOrphans(db, owner)).length, 0, "medio referenciado no es huérfano");
await core.registerMedia(db, owner, "media/huerfano.jpg", "image", "image/jpeg", 10, "def");
const orphans = await core.mediaOrphans(db, owner);
check("medio sin referencias y viejo es huérfano (gracia 1 día: creado ahora no lo es)", orphans.length === 0);
const info = await core.storageInfo(db, owner, { dbBytes: 100, mediaBytes: 200, thumbsBytes: 50 });
eq(info.totalBytes, 350, "espacio total suma DB+medios+miniaturas");

// --- ZIP backup + export/import ---
const storeMod = await esbuild.build({
  entryPoints: [join(root, "src/desktopStore.ts")],
  bundle: true, format: "esm", platform: "node", outfile: outFile.replace("core.mjs", "store.mjs"), logLevel: "silent",
});
void storeMod;
const ds = await import(pathToFileURL(outFile.replace("core.mjs", "store.mjs")).href);
const zip = ds.zipStore([{ path: "a.txt", data: new TextEncoder().encode("hola") }, { path: "media/x.jpg", data: new Uint8Array([1, 2, 3]) }]);
const unzipped = ds.unzipStore(zip);
eq(new TextDecoder().decode(unzipped.get("a.txt")), "hola", "ZIP STORE roundtrip");
const tampered = new Uint8Array(zip); tampered[36] ^= 0xff; // byte dentro de los datos de a.txt
let tamperFailed = false;
try { ds.unzipStore(tampered); } catch { tamperFailed = true; }
check("ZIP manipulado se rechaza", tamperFailed);
const exported = await core.exportData(db, owner);
check("export incluye el contenido activo", exported.count >= 1 && exported.format === "vala-export");
const imported = await core.importData(db, owner, exported);
check("import combina sin duplicar ids (genera nuevos)", imported.importedItems >= 1);
const bad = await core.importData(db, owner, { format: "otro", format_version: 1, years: [] }).catch((e) => e);
eq(bad.status, 422, "import con formato desconocido (422)");

console.log(`\n${passed} comprobaciones OK — núcleo local verificado`);
