# VALA Desktop offline — diseño, formatos y aceptación

La vía web (Spring Boot + PostgreSQL + R2) sigue intacta. Este documento
cubre solo el perfil Tauri: SQLite local + archivos en la carpeta de datos.

## Arquitectura

```
React (frontend/src) ──invoke vala_*──> núcleo Rust (src-tauri/src/vala_*.rs)
        │                                   │ rusqlite (parametrizado) + Argon2id
        └─ fallback TS ──> plugin-sql ──> desktopCore.ts (misma lógica, PBKDF2)
```

- El frontend nunca ejecuta SQL arbitrario ni hace `fetch` a `/api/v1` en
  modo Tauri. Las operaciones sensibles/datos pasan por comandos Tauri
  tipados (`vala_auth`, `vala_board`, `vala_trash`, `vala_media`,
  `vala_backup`, `vala_drafts`, `vala_storage`).
- Si el núcleo Rust no está disponible, el fallback TS usa la misma lógica
  (`frontend/src/desktopCore.ts`, verificada con
  `node scripts/desktop-offline-check.mjs`, 71 comprobaciones contra
  `node:sqlite`). El fallback usa PBKDF2-SHA256 (120k iteraciones, sal
  única); **nunca SHA-256 directo para contraseñas**. Las cuentas viejas
  con SHA-256 se re-hashean a PBKDF2 (o Argon2id en Rust) al iniciar sesión.
- Borradores: SQLite (`drafts`), única fuente en Desktop. No dependen de
  `navigator.locks`, `BroadcastChannel` ni eventos `online`; el orden lo da
  una cola propia por borrador. En web siguen en Dexie/IndexedDB.

## Esquema SQLite (versión 3, `vala.db` en app_local_data_dir)

Migraciones en `schema_migrations`, cada una en transacción y una sola vez.
El esquema viejo (tablas sin `owner` + tabla `trash` separada) se migra sin
perder datos: se copian años/tableros/fichas con el `owner` de la primera
cuenta y las filas de `trash` pasan a `deleted_at`.

| Tabla | Contenido |
|---|---|
| `accounts` | id, name, email único, password_hash (Argon2id/PBKDF2), recovery_hash (solo SHA-256 del código), epoch, created_at |
| `years` | (owner, year) |
| `boards` | (owner, year, month), version, reset_version, content JSON, deleted_at (papelera) |
| `items` | id UUID, (owner, year, month), kind, version, content JSON, created_at, deleted_at |
| `drafts` | key, user, path, kind, field, original, reset_version, version, content, token |
| `media` | id, owner, relative_path único, kind, mime, size_bytes, checksum SHA-256, thumb_path, refcount |
| `settings` | key/value: `session_owner` (solo el id, ningún secreto), `schema_version`, intentos de login |

Índices en items/boards/media/drafts/accounts; `PRAGMA foreign_keys=ON`, WAL.
Medios: bytes en `media/<uuid>.<ext>` y miniaturas en `thumbs/<uuid>.webp`;
en la base solo rutas **relativas** y metadatos. Las referencias absolutas
o `asset://` viejas se convierten a relativas si el archivo existe.

## Contratos locales (iguales que el backend web)

- `GET /years` → años desc; `POST /years/:year` crea el año y sus 12 meses (409 si existe).
- `GET /years/:year` → `[{month, content (sin blocks), deleted_at}]`.
- `GET /boards/:y/:m[?overview=true]` → `{version, resetVersion, content, items}`.
  Con `overview=true`, el tablero pierde `blocks` y las fichas entry/page
  quedan solo con `{title}`.
- `PUT /boards/:y/:m` y `PUT /boards/:y/:m/items/:id` exigen `version` y
  `resetVersion` coincidentes; si no, 409. Devuelven la nueva versión.
  Las fichas nuevas se crean con `version: 0` y quedan en versión 1.
- `DELETE /items/:id` y `DELETE /boards/:y/:m` → papelera (soft-delete).
- `DELETE /boards/:y/:m/content?version=…` vacía el mes, borra sus fichas
  (activas y en papelera), sube `resetVersion` y borra sus borradores.
- `GET /trash` → fichas y tableros con `deleted_at` dentro de 7 días.
  `POST /trash/items/:id` y `/trash/boards/:y/:m` restauran.
  `DELETE /trash/items/:id`, `DELETE /trash/boards/:y/:m` y
  `POST /trash/empty` borran definitivamente (y liberan sus medios si
  nadie más los referencia). La purga de vencidos corre al arrancar.
- Auth: registro solo si no hay cuenta (409 si la hay); login sin bloqueo
  temporal (reintentos ilimitados); `/recover` con código de 72 caracteres,
  un solo uso, rota el código y sube `epoch`; cambio de contraseña
  (conserva el código de recuperación que el usuario ya conoce; solo
  `/recover` lo rota); `/me` refleja la sesión persistida en `settings`.

## Formato de copia `.vala` (ZIP STORE)

```
vala.db            copia consistente de SQLite
media/<uuid>.<ext> todos los medios
thumbs/<uuid>.webp miniaturas
manifest.json      {format:"vala-backup", format_version:1, app_version,
                    schema_version, created_at,
                    files:[{path, sha256, size}]}
```

La restauración valida manifiesto y checksums **antes** de tocar datos,
guarda una copia previa (`backups/pre-restore-<fecha>.vala.db`) y revierte
si algo falla. Los medios del manifiesto que no se puedan recuperar se
informan en `missingMedia`.

## Formato de exportación de recuerdos (`vala-export` v1)

```json
{ "format": "vala-export", "format_version": 1, "exported_at": "…",
  "owner": "<id>", "count": 12,
  "years": [{ "year": 2026, "boards": [
    { "month": 1, "content": { "title": "…" },
      "items": [{ "id": "<uuid>", "kind": "entry", "content": {…} }] } ] }] }
```

Solo contenido activo (sin papelera). La importación combina: crea los
años/meses que falten, fusiona el contenido del tablero (el núcleo Rust
solo lo escribe si estaba vacío; el fallback TS lo fusiona), inserta fichas
con id nuevo si el id ya existe y cuenta los registros inválidos en
`skipped`. Tamaño máximo 50 MiB. Los medios no viajan en este JSON: usa
la copia `.vala` para un respaldo íntegro.

## Medios

- Importación con diálogo nativo (Rust) o `<input type=file>` (fallback);
  extensiones: imágenes png/jpg/jpeg/webp/gif y audio
  mp3/m4a/aac/ogg/opus/wav/flac; máximo 25 MiB; se comprueba la firma
  mágica real, no solo la extensión.
- Miniaturas locales 320px WebP con orientación EXIF (best-effort) en el
  fallback TS (canvas). El núcleo Rust no genera miniaturas (no incluye
  crate de imagen): las fotos se sirven a tamaño completo y `thumbs_bytes`
  es 0 en ese camino; las miniaturas no se muestran hoy en ninguna vista,
  así que no hay diferencia visible. Mejora futura: añadir el crate `image`.
- Reproducción con `<audio>` sobre URLs `asset://` resueltas en runtime
  desde la ruta relativa; tras reinicio o reubicación siguen funcionando
  porque en la base nunca se guarda la ruta absoluta.
- Huérfanos: medios sin referencias y con más de 1 día de antigüedad se
  listan en Ajustes y se limpian con acción explícita. Disco lleno: error
  claro y sin registros parciales (la escritura del medio y su registro
  van juntas; si falla una, falla la operación).

## Errores comprensibles

| Situación | Mensaje |
|---|---|
| Base dañada / migración fallida | Se muestra en el arranque con la opción de reintentar; la migración no borra datos y deja copia previa |
| Sin espacio | “El archivo o la cuota supera el límite.” sin registros parciales |
| Archivo inválido / medio ausente | “Este formato de archivo no es compatible.” / “La foto o canción ya no está disponible en este dispositivo.” |
| Copia inválida | “Copia inválida: …” con el motivo (manifiesto, checksum o formato) |
| Recuperación | “Revisa el código de acceso.” (código de un solo uso) |

## Matriz de aceptación offline (para Windows/WebView2)

1. Instalar el NSIS en Windows limpio sin internet: abre y muestra el inicio.
2. Crear cuenta, cerrar y reabrir: la sesión local persiste; varios intentos
   con contraseña incorrecta no bloquean el acceso; recuperar con la
   llave cambia la contraseña y la llave vieja ya no sirve.
3. Crear año, abrir cada mes, crear/editar/leer/borrar/restaurar los 8
   tipos (entry, memory, photo, track, favorite, learning, goal, page);
   años, meses, objetivos y resumen coinciden con lo guardado.
4. Cerrar la app a mitad de una edición: el borrador sobrevive y se
   puede reintentar desde Borradores; vaciar el mes invalida borradores
   viejos (`resetVersion`).
5. Importar foto y audio: se ven/escuchan tras reiniciar; miniaturas,
   papelera y borrado mantienen las referencias.
6. Crear copia `.vala`, borrar contenido, restaurar: todo vuelve; exportar
   e importar recuerdos combina sin duplicar.
7. Con Wi-Fi desconectado y sin Spring/Neon/R2: todo lo anterior funciona;
   el monitoreo de red no muestra llamadas a `/api/v1`.
8. Permisos Tauri mínimos: sin acceso fuera de la carpeta de datos de VALA.
9. Actualizar la app: los datos y la versión de esquema se conservan
   (migraciones); desinstalar no borra la carpeta de datos.

## Limitaciones honestas

- El `.exe` NSIS debe generarse en Windows (`npm run tauri build`); en
  Linux solo se verifican el build web, el núcleo local y `cargo check`.
- Sin firma de código: Windows mostrará la advertencia habitual al instalar.
- La contraseña protege el acceso en la app; no cifra la base ni los
  archivos en disco.
- No hay sincronización entre Desktop y web en esta fase.
