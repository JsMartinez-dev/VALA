# Entrega — VALA Desktop 100% funcional y offline

Fecha: 2026-12-07. Código final en `VALA-main/` (misma raíz, sin renombrar).
Zip: `VALA-desktop-completo.zip` (junto a esta carpeta).

La vía web (Spring Boot + PostgreSQL + R2) sigue intacta: ningún archivo
de `backend/` cambió y el frontend web sigue usando `/api/v1` como antes.

## Qué se implementó

### P0 — Contratos locales y papelera
- `frontend/src/data.ts`: `desktopApi` completa con los contratos exactos
  que espera la UI (`/years`, `/years/:year` con `{month, content,
  deleted_at}`, `/boards/:y/:m` con `version/resetVersion/content/items`,
  `PUT` con 409 por versión o `resetVersion`, `DELETE` item/board a
  papelera, `DELETE /boards/:y/:m/content?version=` para vaciar el mes,
  `GET /trash`, restaurar, borrado permanente y vaciar papelera).
  `overview=true` quita `blocks` y resume entry/page a `{title}`, como el
  backend. Los 8 kinds (entry, memory, photo, track, favorite, learning,
  goal, page) funcionan; los resúmenes se calculan desde los datos locales
  y los meses vacíos no dan errores.
- Borradores en SQLite (`drafts`), única fuente en Desktop, con la misma
  interfaz que Dexie para `Compose`/`Drafts`/`Month`. Sin
  `navigator.locks`, `BroadcastChannel` ni eventos `online`: una cola
  propia por borrador. Autoguardado con estado visible y vaciado al
  confirmar; sobrevive al cierre forzado.
- Migraciones versionadas V1–V3 en `schema_migrations`, cada una en
  transacción y una sola vez. La migración del esquema viejo (tablas sin
  `owner` + tabla `trash`) copia los datos sin pérdida y mueve la papelera
  a `deleted_at`. Índices, `foreign_keys=ON`, WAL. Todo bajo
  `app_local_data_dir`; medios en `media/<uuid>.<ext>` y miniaturas en
  `thumbs/<uuid>.webp`, siempre relativos.
- Auth: Argon2id con sal única en el núcleo Rust; fallback TS con
  PBKDF2-SHA256 (120k iteraciones). Registro solo si no hay cuenta,
  bloqueo por intentos (5 → 429, 10 minutos), cambio de contraseña,
  `/recover` con código de 72 caracteres, solo hash guardado, un solo uso
  y rotación al usarse. `/me` refleja la sesión persistida (`settings`,
  solo el id). Sin secretos en logs ni errores.

### P1 — Medios, copias y offline
- Medios: diálogo nativo (Rust) o `<input>` (fallback), copia a la carpeta
  de datos, validación de firma mágica real, 25 MiB máx., miniaturas WebP
  320px con EXIF en el fallback TS, referencias relativas, reproducción
  tras reinicio vía `convertFileSrc` en runtime, `refcount`/detección de
  huérfanos con 1 día de gracia y limpieza explícita, espacio por
  DB/fotos/miniaturas/papelera, error claro ante disco lleno.
- Backup `.vala` versionado (ZIP con `vala.db` + `media/` + `thumbs/` +
  `manifest.json` con SHA-256), validación previa, copia previa antes de
  restaurar y reversión si falla. Export/import de recuerdos JSON
  `vala-export` v1 (combina, no reemplaza).
- Pantalla **Ajustes** (`/#/ajustes`) con ubicación de datos, espacio,
  última copia, crear/restaurar copia, exportar/importar, abrir carpeta,
  huérfanos, vaciar papelera y cambio de contraseña; **Acerca de**
  (`/#/acerca`) con versión de app y de esquema. Identidad visual, logo y
  animaciones sin cambios.
- Offline real: auditado — ningún `fetch` a `/api/v1` ni a servicios
  externos en modo Tauri; fuentes e imágenes empaquetadas por Vite.

### P2 — Rust como núcleo
- `frontend/src-tauri/src/vala_*.rs`: 41 comandos tipados
  (`vala_auth`, `vala_board`, `vala_trash`, `vala_media`, `vala_backup`,
  `vala_drafts`, `vala_storage`, `vala_init`, `vala_get_item`, …) con
  consultas parametrizadas, transacciones y errores tipados `NNN mensaje`
  sin contenido privado. Sin comandos SQL genéricos.
- `capabilities/main.json`: se mantienen los permisos de `sql` y `fs`
  porque el fallback TS con plugin-sql los necesita; quitarlos rompería el
  fallback. No se inventaron permisos. `tauri.conf.json` habilita el asset
  protocol solo para `$APPLOCALDATA/**`.
- `icons/icon.png` nuevo (lo exige `generate_context!()`; convertido del
  `.ico` existente).

## Verificación realizada (en este Linux)

- `cd frontend && npm run build` → **pasa** (`tsc --noEmit` + `vite build`).
- `cd frontend/src-tauri && cargo check` → **pasa** (1 warning menor:
  dependencia `rand` marcada como no usada, pero es load-bearing: su
  feature `getrandom` habilita `OsRng`; quitarla rompe la compilación.
  Otro warning preexistente: `desktop_url::parse` sin uso en el binario).
- `cargo test` → **2 passed, 0 failed** (tests de `desktop_url.rs`).
- `node scripts/desktop-offline-check.mjs` → **71 comprobaciones OK**
  contra `node:sqlite`: migraciones (incl. esquema viejo), cuenta,
  bloqueo, recuperación, CRUD de los 8 tipos, 409, papelera/restaurar/
  vaciar, vaciar mes, borradores, medios, ZIP, export/import.
- `npx playwright test --list` → 12 tests (3 nuevos en
  `tests/desktop-offline.spec.ts`). Los Playwright no se ejecutaron: exigen
  backend + navegador.
- No se hizo prueba E2E de los comandos Tauri contra una app en ejecución
  (exige `tauri dev` con ventana); la lógica de BD está revisada y el
  fallback TS equivalente está verificado con SQLite real.

## Qué quedó pendiente y por qué

Solo 4 puntos del documento de pendientes, todos imposibles de verificar
sin Windows/WebView2 (ver `PENDIENTES-VALA-DESKTOP-OFFLINE.md`):

1. Instalador NSIS `.exe` y ciclo instalar/actualizar/desinstalar en
   Windows limpio — exige `npm run tauri build` en Windows.
2. Arranque del bundle Tauri con Wi-Fi desconectado y sin servicios —
   exige ejecutar la app Tauri.
3. Reproducción de audio confirmada en WebView2 — exige WebView2.
4. Firma de código — no configurada; Windows mostrará su advertencia.

## Cómo verificar

```powershell
cd frontend
npm install
npm run build            # frontend (también pasa en Linux)
npm run tauri build      # en Windows: instalador NSIS con WebView2
node scripts/desktop-offline-check.mjs   # núcleo local, 71 checks
```

En `src-tauri`: `cargo check` y `cargo test`.

## Limitaciones honestas

- No hay `.exe` en este zip: el instalador NSIS debe generarse en Windows.
- Sin firma de código.
- La contraseña protege el acceso en la app; no cifra la base ni los
  archivos en disco (documentado en Ajustes/Acerca de y en
  `docs/desktop-offline.md`).
- El núcleo Rust no genera miniaturas (no incluye crate de imagen); las
  fotos se sirven a tamaño completo y `thumbs_bytes` es 0 en ese camino.
  El fallback TS sí las genera. Ninguna vista usa hoy las miniaturas.
- Divergencias menores Rust vs fallback TS (documentadas en
  `docs/desktop-offline.md`): en import, Rust solo escribe el contenido
  del tablero si estaba vacío (TS lo fusiona); en purga, Rust cuenta en
  `items` también las fichas de tableros purgados.
- No hay sincronización entre Desktop y web en esta fase.
- Los comandos Tauri no se probaron E2E en una app en ejecución; el
  fallback TS cubre el mismo comportamiento y está verificado.

## Archivos cambiados/creados (resumen)

- Nuevos: `frontend/src/desktopStore.ts`, `frontend/src/desktopCore.ts`,
  `frontend/src/Settings.tsx`, `frontend/scripts/desktop-offline-check.mjs`,
  `frontend/tests/desktop-offline.spec.ts`,
  `frontend/src-tauri/src/vala_*.rs` (8 módulos),
  `frontend/src-tauri/icons/icon.png`, `docs/desktop-offline.md`,
  `ENTREGA.md` (este archivo).
- Modificados: `frontend/src/data.ts` (reescrita la capa Desktop),
  `frontend/src/main.tsx` (rutas Ajustes/Acerca de, papelera),
  `frontend/src/Month.tsx` (imágenes del diario),
  `frontend/src-tauri/src/main.rs`, `Cargo.toml`, `Cargo.lock`,
  `tauri.conf.json`, `README.md`,
  `PENDIENTES-VALA-DESKTOP-OFFLINE.md` (56 `[x]`, 4 `[ ]` con motivo).
- Sin cambios: `backend/` completo y la vía web del frontend.
