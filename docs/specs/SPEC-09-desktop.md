# SPEC-09 — VALA para Windows

Abrir el diario de VALA desde una aplicación instalable en Windows x64 y acceder a la misma cuenta y los mismos datos que desde la web.

Depende de SPEC-00 y SPEC-01. Los flujos de SPEC-02 a SPEC-08 se reutilizan desde el frontend actual.

## Requisitos

- **RF-09-01** Instalar, abrir y desinstalar VALA mediante un instalador NSIS `.exe` por usuario. Mantener el título, el logotipo, el diseño y la pantalla de carga de React en la ventana de VALA.
- **RF-09-02** Reutilizar React, TypeScript, Vite y la API Spring Boot sin bifurcar pantallas, modelos o almacenamiento. Web y escritorio consultan PostgreSQL y R2 a través del mismo servidor.
- **RF-09-03** Mantener la sesión HttpOnly y SameSite=Strict, Secure en HTTPS. El frontend, la API y la comprobación de acceso a medios conservan su origen común y las rutas relativas `/api/v1`. La API mantiene su protección de escritura y CORS sin excepciones para el escritorio.
- **RF-09-04** Conceder al contenido web cero capacidades IPC. Limitar la navegación principal al origen de VALA configurado al compilar. Bloquear ventanas emergentes y mantener la consola de desarrollo fuera del ejecutable de distribución.
- **RF-09-05** Ejecutar una sola ventana WebView2 sin empaquetar otra copia del navegador, una JVM o una base de datos. Mantener las optimizaciones del frontend compartido y medir el arranque y la memoria durante una prueba de escritorio.
- **RF-09-06** Configurar Neon mediante variables privadas de Spring Boot y TLS con verificación de identidad. El instalador solo recibe la URL pública de VALA.

## Decisiones técnicas

El ejecutable abre el frontend alojado por el despliegue de VALA. El usuario necesita acceso al servidor para iniciar la aplicación. Se mantienen los borradores, el caché disponible y la sesión de WebView2 en el perfil propio de escritorio, con inicio de sesión independiente del navegador. WebView2 puede reproducir medios y seguir la redirección firmada a R2 como en la web.

En desarrollo `tauri dev` abre Vite en `127.0.0.1:5173`, con su proxy actual a Spring. Para distribución se requiere una URL HTTPS en la raíz de un origen y se incluye en el binario al compilar. Se permite un origen HTTP de loopback únicamente en una compilación local de verificación explícita. Utilizar la raíz mantiene las rutas actuales, incluido `HashRouter`.

## Plan y verificación

| Orden | Trabajo | Verificación |
| --- | --- | --- |
| 1 | Auditar Windows, la rama y el flujo web; instalar MSVC y SDK si faltan. | `rustc --version`, `cargo --version`, `npm run tauri -- info` |
| 2 | Integrar la ventana y el instalador en `frontend/src-tauri`. | Validación del origen, compilación Rust e instalador NSIS |
| 3 | Configurar la conexión de Spring a Neon y revisar el aislamiento con R2 y las políticas HTTP. | Comprobación de solo lectura en Neon y pruebas de escrituras y sesión en una base aislada |
| 4 | Ejecutar pruebas web y nativas y documentar operaciones. | Playwright, apertura del `.exe`, arranque visual, autenticación, diario y medios |

## Criterios de aceptación

- Vala abre desde el instalador y muestra la misma pantalla de carga, identidad visual e interfaz que en la web.
- Inicio y cierre de sesión, recarga, creación de un año y uso de medios funcionan en escritorio con una cuenta de prueba. La batería web sigue pasando.
- El cliente de escritorio no concede comandos del sistema a la página ni amplía CORS. Las operaciones de escritura siguen exigiendo el encabezado actual.
- El instalador y los archivos versionados contienen únicamente configuración pública. Las pruebas que escriben usan PostgreSQL y almacenamiento de prueba.
- La guía de operación permite reproducir el desarrollo, la compilación, la instalación y la configuración privada de la base de datos.
