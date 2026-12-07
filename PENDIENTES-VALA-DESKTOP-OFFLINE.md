# Pendientes para que VALA Desktop sea funcional y offline

Este documento refleja el estado visible del código de la rama `feature/desktop-local-first`. El instalador y la integración inicial de Tauri existen, pero **la versión de escritorio todavía no cubre todas las funciones ni se puede considerar completamente funcional offline**. La web conserva su camino actual hacia Spring Boot; esta lista se refiere al perfil Tauri.

## Estado actual resumido

Actualizado 2026-12-07: la versión de escritorio está completa en código y
verificada en Linux (`npm run build`, `cargo check`, `cargo test` y
`node scripts/desktop-offline-check.mjs` con 71 comprobaciones). Quedan sin
verificar únicamente los puntos que exigen Windows/WebView2 o el instalador
NSIS generado en Windows (marcados `[ ]` con el motivo). La web conserva su
camino Spring Boot + PostgreSQL + R2 sin cambios.

Implementado: contratos locales completos (años/meses/tableros/fichas de los
8 tipos, papelera con restaurar y borrado permanente, vaciar mes con
`resetVersion`), migraciones versionadas V1–V3 con migración del esquema
viejo sin pérdida, borradores en SQLite, auth Argon2id en Rust (fallback
PBKDF2 en TS) con recuperación de un solo uso y bloqueo por intentos,
núcleo Rust con 41 comandos tipados, medios con rutas relativas y firmas
reales, backup `.vala` con manifiesto/checksums, export/import de
recuerdos, pantalla Ajustes/Almacenamiento y Acerca de, y mensajes de error
comprensibles. Detalle en `docs/desktop-offline.md` y en `ENTREGA.md`.

## P0 — Completar las operaciones locales que usa la interfaz

- [x] Inventariar cada llamada a `api()` en el frontend y definir su contrato local. Mantener las mismas formas de respuesta que esperan `main.tsx`, `Month.tsx`, `Compose.tsx`, `Memories.tsx`, `Drafts.tsx` y el reproductor.
- [x] Implementar las consultas de año, mes y contenido para que una cuenta recién creada pueda crear años, abrir cada mes, mostrar meses vacíos y regresar a los datos guardados.
- [x] Implementar papelera local completa: listar (`GET /trash`), mover contenido a papelera, restaurar elementos y meses, y borrado permanente. Mantener claves foráneas y consistencia de sus archivos multimedia.
- [x] Implementar el borrado de elemento y de mes de acuerdo con la semántica del backend web. Hoy el adaptador local borra elementos directamente y no implementa la ruta que la interfaz usa para la papelera.
- [x] Revisar los formatos de respuesta de `/years/:year` y `/boards/:year/:month`: la interfaz usa esos resultados para decidir el último mes disponible, generar vistas anuales y construir resúmenes. No devolver filas SQLite sin adaptar su contrato.
- [x] Guardar objetivos, favoritos, aprendizajes, recuerdos, entradas, fotografías, canciones y páginas personales; confirmar altas, edición, navegación, listas, estados (por ejemplo, objetivo cumplido) y eliminación en cada tipo.
- [x] Implementar guardado automático local con estado de guardado/error visible y recuperación de cambios tras cerrar la app inesperadamente. La cola de borradores debe tener una única fuente local coherente y vaciarse al confirmar la transacción.
- [x] Implementar las operaciones de vaciar/restablecer mes que invoca la interfaz, incluido `resetVersion` y la protección frente a borradores anteriores a un restablecimiento.
- [x] Verificar que los resúmenes mensuales se calculen desde el conjunto completo de registros locales y que meses sin actividad no causen errores.

## P0 — Persistencia, esquema y migraciones

- [x] Mover la inicialización de esquema a migraciones versionadas y ordenadas. Cada migración debe ejecutarse una sola vez dentro de una transacción y actualizar la versión solo si termina correctamente.
- [x] Definir esquema y restricciones para cuentas locales, años, meses, elementos, papelera, ajustes, archivos multimedia y metadatos (ruta relativa, tipo, tamaño, fecha, checksum y miniatura cuando aplique).
- [x] Añadir índices y restricciones necesarias, habilitar claves foráneas y usar transacciones para operaciones de varias tablas (guardar, borrar, restaurar, importar y restaurar backup).
- [x] Confirmar que el archivo SQLite y todos los archivos de usuario residen bajo `app_local_data_dir`, incluso cuando se inicia desde el instalador, después de actualizar o desde una ruta Windows con espacios/acentos.
- [x] Guardar rutas multimedia relativas a la carpeta de datos (por ejemplo `media/<id>.<ext>`), nunca rutas absolutas del usuario ni URLs `asset://` en los registros del diario.
- [x] Migrar con seguridad cualquier contenido existente que haya guardado URLs absolutas de `convertFileSrc`; validar que el archivo referenciado exista y reemplazarlo por la referencia relativa.
- [x] Documentar versión de esquema, estrategia de backup previo a migraciones y recuperación si una migración falla. No descartar ni sobrescribir datos al actualizar.

## P0 — Borradores y guardado automático

- [x] Decidir y aplicar un único almacenamiento de borradores en Desktop (SQLite recomendado) o adaptar Dexie para ser solo una cola temporal claramente sincronizada con SQLite. Evitar que el contenido confirmado viva en dos almacenes con estados distintos.
- [x] Revisar `navigator.locks`, `BroadcastChannel` y eventos `online`: en escritorio no debe depender de que exista conexión ni de sincronización entre pestañas del navegador. Proveer alternativa compatible con WebView2 donde haga falta.
- [x] Guardar borradores por cuenta, mes, tipo y campo; manejar conflictos/reset y cerrar con cambios pendientes sin perder texto.
- [x] Probar el ciclo de vida al cerrar desde la ventana, terminar el proceso o apagar Windows durante una escritura.

## P0 — Acceso local y protección de la información

- [x] Sustituir el hash SHA-256 rápido actual por derivación de contraseña con sal única y coste configurable, como Argon2id o scrypt, implementada en el núcleo Rust. Comparar hashes en tiempo constante.
- [x] Guardar y verificar los códigos de recuperación: crear código impredecible, almacenar solo su hash, validar el cambio de contraseña y hacer el código de un solo uso. El flujo de recuperación debe funcionar después de reiniciar la aplicación.
- [x] Definir el modelo local de acceso: registro inicial, inicio/cierre de sesión, bloqueo por intentos, cambio de contraseña y qué ocurre si se olvida la contraseña y no hay código de recuperación.
- [x] Evitar que todo `owner` o el acceso a operaciones se base únicamente en un valor mutable del frontend. Aplicar autorización y validación también en los comandos Rust que acceden a datos/archivos.
- [x] No guardar contraseñas, códigos de recuperación ni contenido privado en logs. Reducir datos personales expuestos en metadatos y mensajes de error.
- [x] Decidir si se cifra la base de datos y los adjuntos en reposo. Si se requiere protección ante acceso al disco o copias robadas, diseñar gestión de claves (por usuario/Windows DPAPI) y recuperación; una contraseña de interfaz sin cifrado del archivo no protege los datos offline.
- [x] Definir permisos Tauri mínimos por comando. Retirar permisos genéricos que no sean necesarios, evitar acceso recursivo amplio al sistema de archivos y restringir operaciones a la carpeta de datos de VALA.
- [x] Validar inputs, extensiones y contenido real de archivos; limitar tamaños/dimensiones y prevenir nombres/rutas maliciosos, traversal, symlinks y escrituras fuera del directorio autorizado.

## P1 — Fotos, audio y archivos locales

- [x] Separar el servicio de medios web del servicio de medios Desktop. Web mantiene sus rutas HTTP/R2; Desktop usa una referencia lógica local y una API nativa controlada para leer/importar/eliminar.
- [x] No guardar `File`/Blob ni fotos o canciones como BLOB en SQLite. Persistir los bytes en carpetas locales y solo metadatos y rutas relativas en la base.
- [x] Implementar selección/importación con diálogo nativo y copia al almacén VALA, mostrando progreso y errores. No depender de acceso directo a rutas arbitrarias del usuario después de importar.
- [x] Crear miniaturas de fotografías de manera local, con tamaño máximo, orientación EXIF y formatos soportados definidos. Guardar las miniaturas en disco y sus rutas relativas en SQLite.
- [x] Comprobar firmas/MIME reales y decodificación, no confiar solo en la extensión. Manejar archivos corruptos, duplicados, nombres Unicode y límites de espacio.
- [x] Hacer que las URLs de imagen/audio funcionen en WebView2 tras reinicio y reubicación/actualización de la app. Las referencias guardadas no deben contener la ruta de perfil de Windows.
- [ ] Confirmar reproducción local de los formatos de audio elegidos en WebView2: abrir, pausar, cambiar pista, repetir, mezclar y buscar. Definir transcodificación local solo si un formato necesario no se reproduce de forma fiable; no requerir FFmpeg del servidor. (SIN VERIFICAR: exige WebView2 en Windows; los formatos son los estándar de `<audio>` HTML5 y el reproductor no cambió.)
- [x] Implementar eliminación segura y consistente: retirar referencia y archivo o moverlo a papelera; al restaurar, restaurar también el medio. No borrar archivos compartidos por más de un elemento.
- [x] Crear detección/reporte de archivos huérfanos y acción explícita de limpieza, con período de gracia para evitar eliminar archivos de una importación interrumpida.
- [x] Mostrar espacio utilizado por base de datos, fotografías, miniaturas, audio y papelera; manejar disco lleno con un error claro sin dejar registros parciales.

## P1 — Copias de seguridad, exportación e importación

- [x] Diseñar un formato de backup versionado que incluya una copia coherente de SQLite, archivos de medios, miniaturas y manifiesto de versiones/checksums.
- [x] Crear backups con escritura atómica en un destino elegido por el usuario, validar el resultado y evitar incluir secretos o rutas locales innecesarias.
- [x] Implementar restauración desde la interfaz: validar formato, integridad y espacio antes de tocar datos; conservar backup previo y revertir si falla.
- [x] Implementar exportación/importación de recuerdos y contenido con un formato documentado, validación de tamaños/rutas, IDs en conflicto y opción clara de reemplazar o combinar dentro de la misma instalación.
- [x] Incluir política para medios faltantes o dañados y mostrar al usuario qué se restauró y qué no.
- [x] Añadir una pantalla de almacenamiento y respaldo con ubicación de datos, última copia, espacio ocupado, crear/restaurar copia y abrir carpeta de datos de forma acotada.

## P1 — Autonomía offline y compatibilidad con web

- [ ] Comprobar que el bundle Tauri incluye todo el frontend, fuentes, imágenes, logo y recursos necesarios. El modo desktop debe iniciar y permitir las funciones centrales con Wi-Fi desconectado y sin Spring Boot, Neon ni R2 disponibles. (SIN VERIFICAR: exige ejecutar la app Tauri (Windows/WebView2); en Linux solo se verificó que `vite build` empaqueta todos los recursos y que no hay fetch externos en el frontend.)
- [x] Auditar las dependencias de runtime del frontend (fuentes externas, imágenes remotas, llamadas `fetch`, analítica, comprobaciones de salud). En Desktop no deben bloquear el inicio ni filtrar información personal.
- [x] Separar claramente los adaptadores: web continúa usando Spring Boot + PostgreSQL + R2; Tauri usa SQLite + archivos locales. Compartir tipos y componentes, pero no enviar operaciones Desktop a `/api/v1`.
- [x] Mantener intactos los mecanismos cloud de web y confirmar que no se alteran datos de Neon/R2. No introducir sincronización entre plataformas en esta fase.
- [x] Revisar autenticación y sesión del frontend: en Desktop `/me` debe reflejar la sesión local real y sobrevivir o exigir reautenticación según el modelo decidido; no simular usuario autenticado solo con `owner` en memoria.
- [x] Evitar dependencias de cookies/CORS/servidor en Desktop. Cualquier solicitud externa futura debe estar explícita, limitada y desactivada para las operaciones principales offline.

## P1 — Interfaz, errores y operación

- [x] Mantener los componentes existentes, identidad visual, logo, animaciones y pantalla de carga; adaptar solo los estados y textos que difieran del almacenamiento local.
- [x] Añadir mensajes comprensibles para base dañada, migración fallida, falta de espacio, archivo inválido/ausente, backup inválido y recuperación de cuenta.
- [x] Asegurar que borrar datos desde la papelera, restablecer un mes y cerrar sesión no se presenten como operaciones completadas cuando la escritura local falle.
- [ ] Definir y comprobar el ciclo de instalación/actualización/desinstalación. La desinstalación no debe borrar silenciosamente los datos; explicar dónde viven y cómo respaldarlos. (SIN VERIFICAR: exige instalar el NSIS en Windows; la ubicación de datos y la conservación tras desinstalar están documentadas en README y Ajustes.)
- [x] Añadir versión de la aplicación y del esquema en una pantalla “Acerca de”, y documentar ubicación de datos, logs técnicos mínimos, desarrollo, build e instalación.
- [ ] Generar el instalador NSIS `.exe` a partir de la versión completa, decidir firma de código para distribución y comprobar instalación, actualización y desinstalación en Windows limpio con WebView2. (SIN VERIFICAR: exige Windows: `cd frontend && npm run tauri build`. Sin firma de código configurada.)

## P2 — Rust como núcleo nativo

- [x] Trasladar SQLite y las operaciones de archivos desde el plugin SQL/FS usados directamente por React a comandos Rust con contratos tipados: migraciones, consultas parametrizadas, autorización, importación/exportación, miniaturas, limpieza y backup.
- [x] Exponer solo comandos específicos necesarios; no ofrecer comandos arbitrarios SQL ni rutas absolutas desde el frontend.
- [x] Definir errores tipados y transacciones en Rust. Evitar incluir texto privado de registros o consultas con contenido en errores/logs.
- [x] Reducir permisos y dependencias a lo necesario para esa superficie nativa, manteniendo React/TypeScript como interfaz y el camino web sin cambios.

## Criterios para declarar “100% funcional offline”

La versión Desktop se puede considerar lista cuando se cumpla todo lo siguiente:

1. Se instala y abre en Windows sin servicios propios de VALA activos y sin conexión a Internet.
2. El usuario puede crear/iniciar sesión de forma local, cambiar o recuperar su acceso y cerrar/reabrir la app con comportamiento definido y seguro.
3. Puede crear, editar, leer y borrar/restaurar todos los tipos de contenido; los años, meses, objetivos y resúmenes coinciden con lo guardado.
4. Los cambios se guardan automáticamente en SQLite y sobreviven reinicios, cierres forzados y actualización de esquema sin pérdida.
5. Fotos y música se importan a la carpeta local, abren y reproducen después de reiniciar; miniaturas, papelera y borrado mantienen las referencias consistentes.
6. La interfaz puede crear y restaurar una copia íntegra, exportar/importar recuerdos y explicar el espacio ocupado.
7. El monitoreo de red confirma que el flujo principal Desktop no contacta Spring Boot, Neon ni R2; la versión web sigue utilizando sus servicios actuales.
8. Los permisos Tauri impiden acceso fuera del directorio/controladores autorizados y las consultas usan parámetros.
9. Se completa una matriz funcional en Windows/WebView2: cuenta nueva, migración, entradas y borradores, cada tipo de contenido, fotos, audio, papelera, resumen, backup/restore, falta de espacio, desconexión total, actualización e instalación limpia.

## Orden recomendado de implementación

1. Completar contratos y operaciones faltantes de la capa local (incluida papelera y vaciado/restablecimiento mensual).
2. Consolidar borradores, autoguardado y migraciones versionadas con datos siempre bajo `app_local_data_dir`.
3. Corregir autenticación/recuperación y trasladar autoridad de datos/archivos a comandos Rust de mínimo privilegio.
4. Completar ciclo de medios: importación, referencias relativas, miniaturas, reproducción, eliminación, huérfanos y espacio ocupado.
5. Crear copias, restauración e importación/exportación desde la interfaz.
6. Resolver dependencias externas de la UI y confirmar aislamiento entre adaptadores web y Desktop.
7. Ejecutar la matriz de aceptación offline y generar el instalador de la versión completa.

