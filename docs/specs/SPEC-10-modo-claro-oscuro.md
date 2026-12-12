# SPEC-10 — Modo claro y oscuro de VALA Desktop

**Versión 1.0 · Feature de escritorio Tauri 2 + WebView2 · SPA compartida con la web · Sin cambios de backend, SQLite ni contratos API.**

## Objetivo y alcance

Permitir que la persona usuaria alterne entre modo día y modo noche desde un control en el extremo derecho de la barra de migas. El cambio debe ser inmediato, conservarse entre reinicios y funcionar sin red ni backend.

La feature se implementa en el bundle React compartido (`frontend/src`). Por tanto, también queda disponible en la vía web, donde la preferencia es local al navegador y no se sincroniza entre dispositivos. No se modifican PostgreSQL, R2, SQLite, Flyway ni `docs/openapi.json`.

Depende de SPEC-00 (fundamentos), SPEC-02 (layout y tablero) y SPEC-09 (VALA Desktop).

**Modelo de tema.** `ThemeMode = "light" | "dark" | "system"` es la preferencia almacenada; `Theme = "light" | "dark"` es el tema resuelto. Sin clave o con `"system"`, se usa `prefers-color-scheme`. El toggle escribe siempre una elección explícita. Valores inválidos o `localStorage` inaccesible se tratan como `system` sin romper la interfaz.

## Reglas funcionales

| ID | Regla |
|---|---|
| RF-10-01 | Mostrar un botón de tema en el extremo derecho de `<header className="crumb">` (`frontend/src/main.tsx:315`), después de las migas, sin desplazarlas ni romper el layout responsive. |
| RF-10-02 | En modo claro mostrar el icono `Moon` de `lucide-react`; en oscuro, `Sun`. `aria-label` y `title` describen la acción: «Activar modo noche» en claro y «Activar modo día» en oscuro. |
| RF-10-03 | Aplicar el cambio de tema de forma inmediata al pulsar, sin recargar ni navegar. |
| RF-10-04 | Persistir la elección explícita en `localStorage` con la clave `vala-theme`, valores `light` o `dark`. |
| RF-10-05 | Sin elección previa, seguir `prefers-color-scheme`. En Windows/WebView2 refleja el modo de aplicaciones del sistema. |
| RF-10-06 | No realizar peticiones de red ni depender de Spring Boot, PostgreSQL o R2 para leer, aplicar o guardar el tema. |
| RF-10-07 | Aplicar el tema mediante `data-theme="light|dark"` en `<html>` y variables CSS semánticas, manteniendo la estética papel/oliva/crema. |
| RF-10-08 | El editor BlockNote debe usar `theme="light"` o `theme="dark"` según el tema resuelto, no un valor fijo. |
| RF-10-09 | Evitar el parpadeo de fondo al arrancar: el tema debe resolverse antes del primer pintado relevante y el fondo inicial debe coincidir con el tema resuelto. |
| RF-10-10 | Respetar `prefers-reduced-motion`: sin transición de colores cuando el usuario pide movimiento reducido. |
| RF-10-11 | Cubrir visualmente splash, autenticación/Access, layout, sidebar, crumb, hojas, tiles, tablero mensual, editor, ajustes, modales, papelera, borradores, reproductor y estados vacíos. |
| RF-10-12 | En la vía web, el control y la persistencia funcionan igual, limitados al perfil del navegador. No se añade almacenamiento de tema en servidor. |
| RF-10-13 | Un valor inválido de `vala-theme` o un fallo de `localStorage` no debe romper la interfaz; se usa `system`. |
| RF-10-14 | Mantener actualizado `<meta name="theme-color">` (`frontend/index.html:6`) con el color de canvas resuelto. |
| RF-10-15 | Sincronizar el tema entre pestañas web mediante el evento `storage`; en Desktop hay una sola ventana. |
| RF-10-16 | La barra de título nativa de Windows queda fuera de esta feature; solo se admite una fase opcional posterior con `setTheme` de Tauri. |

## Casos de uso

### CU-10-01 — Primer arranque siguiendo el sistema
- **Precondición:** No existe `localStorage["vala-theme"]` o vale `"system"`.
- **Flujo principal:** Abrir VALA con el sistema en modo oscuro; la app carga en oscuro sin intervención. Repetir con el sistema en claro.
- **Criterio de aceptación:** `<html data-theme="dark">` con sistema oscuro y `data-theme="light"` con sistema claro; no se escribe la clave solo por abrir.
- **Alternativas:** WebView2 sin `matchMedia`: se asume `light`.

### CU-10-02 — Activar modo noche
- **Precondición:** Tema resuelto claro y sesión iniciada.
- **Flujo principal:** Pulsar el botón con icono de luna en el crumb.
- **Criterio de aceptación:** Fondo, sidebar, hojas y editor pasan a oscuro en el mismo frame; el botón muestra `Sun` y «Activar modo día»; `localStorage["vala-theme"] === "dark"`; no hay peticiones de red.
- **Alternativas:** Si el guardado falla, el tema se aplica en memoria hasta cerrar.

### CU-10-03 — Activar modo día
- **Precondición:** Tema resuelto oscuro.
- **Flujo principal:** Pulsar el botón con icono de sol.
- **Criterio de aceptación:** Vuelve la paleta clara; el botón muestra `Moon` y «Activar modo noche»; `localStorage["vala-theme"] === "light"`.
- **Alternativas:** Si el guardado falla, el tema se aplica en memoria hasta cerrar.

### CU-10-04 — Persistencia entre reinicios
- **Precondición:** Elección explícita guardada.
- **Flujo principal:** Cerrar y volver a abrir `VALA.exe` o `npm run tauri dev`.
- **Criterio de aceptación:** El primer pintado ya usa el tema guardado; no se observa un fondo claro sostenido al arrancar en oscuro; la elección sigue en `vala-theme`.
- **Alternativas:** Si la clave desaparece, se vuelve a `system`.

### CU-10-05 — Cambio del tema del sistema
- **Precondición:** Modo `system` (sin clave o con `"system"`).
- **Flujo principal:** Cambiar Windows de claro a oscuro con VALA abierta.
- **Criterio de aceptación:** La app cambia sin recargar. Tras una elección explícita, los cambios del sistema dejan de aplicarse.
- **Alternativas:** Con movimiento reducido, el cambio es instantáneo, sin transición.

### CU-10-06 — Almacenamiento no disponible o corrupto
- **Precondición:** `localStorage` bloqueado, lleno o con `vala-theme = "blue"`.
- **Flujo principal:** Abrir la app y pulsar el toggle.
- **Criterio de aceptación:** La app arranca en `system`; el toggle cambia el tema en memoria; no hay excepción visible ni pantalla rota.
- **Alternativas:** Si el guardado falla, el cambio sigue aplicándose hasta cerrar.

### CU-10-07 — Editor y superficies en modo noche
- **Precondición:** Modo oscuro activo.
- **Flujo principal:** Abrir un mes, editar una entrada, abrir Ajustes, Papelera, Borradores, un diálogo de recuerdo y el reproductor.
- **Criterio de aceptación:** BlockNote usa su tema oscuro; textos, placeholders, bordes, inputs, botones, tablas, modales y scrollbars conservan contraste AA; no quedan fondos blancos inesperados salvo marcos de foto deliberados.
- **Alternativas:** Las texturas de papel pueden conservarse claras, pero su texto debe usar el token de tinta sobre papel.

### CU-10-08 — Vía web
- **Precondición:** SPA servida por Spring Boot con CSP activa.
- **Flujo principal:** Abrir la web, alternar el tema y recargar.
- **Criterio de aceptación:** El toggle aparece igualmente; el arranque no genera errores CSP; la preferencia persiste en el navegador; el backend no recibe ni almacena el tema.
- **Alternativas:** Si el navegador bloquea `localStorage`, se usa `system` durante la sesión.

## Requisitos no funcionales

| ID | Requisito |
|---|---|
| NFR-10-01 | El cambio de tema debe completarse visualmente en menos de 100 ms y sin recargar. |
| NFR-10-02 | Cero llamadas de red asociadas al tema; verificado en DevTools con la pestaña Network. |
| NFR-10-03 | Contraste mínimo 4.5:1 para texto normal y 3:1 para texto grande, iconos funcionales, bordes de inputs y foco, en ambos temas. |
| NFR-10-04 | Sin flash blanco perceptible en arranque; el fondo inicial se pinta con el tema resuelto. |
| NFR-10-05 | Sin transición de color con `prefers-reduced-motion: reduce`. |
| NFR-10-06 | Sin desplazamiento de layout al añadir el botón; verificado a 390, 820 y 1440 px. |
| NFR-10-07 | Sin nuevas dependencias npm: `lucide-react` ya está instalado. |
| NFR-10-08 | Compatible con WebView2 de Windows 10/11 y con navegadores modernos de la vía web. |
| NFR-10-09 | El script de arranque temprano debe ser un archivo externo del mismo origen para cumplir `script-src 'self'` de `WriteGuard` (`backend/.../WriteGuard.java:34`). No se usa script inline en la web. |
| NFR-10-10 | Sin migraciones de datos; el tema no forma parte de `vala.db` ni de PostgreSQL. |
| NFR-10-11 | La preferencia es local al perfil/origen: `localStorage` de WebView2 en Desktop y del navegador en web. No hay sincronización entre dispositivos. |
| NFR-10-12 | El tema debe resolverse antes del primer pintado relevante mediante un script externo temprano y una regla mínima de fondo; `prefers-color-scheme` se reevalúa mientras el modo sea `system`. |
| NFR-10-13 | Accesibilidad: botón operable por teclado, foco visible, nombre accesible dinámico y sin `aria-pressed` contradictorio. |
| NFR-10-14 | Rollback limpio: retirar el control y el script no deja datos ni migraciones pendientes; una clave `vala-theme` huérfana es inocua. |

## Fuera de alcance

- Tematizar la barra de título nativa de Windows; fase opcional separada con `setTheme` y permiso de Tauri.
- Guardar el tema en backend, PostgreSQL o SQLite; sincronizarlo entre dispositivos.
- Programación horaria automática día/noche.
- Modo de alto contraste, OLED puro negro, temas personalizados o tema por mes.
- Añadir el toggle en splash o en la pantalla de autenticación; solo aparece tras iniciar sesión, en el crumb.
- Cambiar la identidad visual, las fotografías o las texturas de papel más allá de la paleta.
- Nuevas dependencias npm o cambios en contratos OpenAPI.
