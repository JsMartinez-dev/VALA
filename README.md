# Vala

> Un espacio privado para guardar lo que fui, disfrutar lo que soy y abrazar lo que seré.

**Estado.** Diario multiusuario con aceptación automatizada local. Consulta los hallazgos y las validaciones pendientes antes de publicar. [Auditoría](docs/AUDIT.md) · [Plan y resultados](docs/IMPLEMENTATION_PLAN.md)

## Abrir el diario

El logotipo oficial está en `frontend/public/logo/VALA-LGOO.png`. La apertura se muestra al iniciar la aplicación y preparar la sesión. Los años, las fichas y los borradores de las instalaciones anteriores siguen disponibles con sus identificadores originales.

Configura DATABASE_PASSWORD en el entorno de Spring Boot y DATABASE_USER si tu rol de PostgreSQL difiere de `diario`. La guía de operación incluye los pasos para instalaciones existentes.

Abre `backend` en IntelliJ IDEA y pulsa **Run** junto a `main` en `Diario.java`. Spring Boot sirve la API en el puerto 8087 y usa PostgreSQL en `localhost:5432/entre_dias`. En una terminal, ejecuta `npm run dev` desde `frontend` y abre [el diario en Vite](http://127.0.0.1:5173/).

## VALA Desktop (Windows, 100% offline)

La aplicación de escritorio es Tauri 2 + React y **no usa Spring Boot, PostgreSQL, Neon ni R2**: guarda todo en SQLite local (`vala.db`) y archivos en la carpeta de datos del usuario. La vía web sigue intacta y no se sincroniza con Desktop en esta fase.

### Instalar y desarrollar (Windows)

```powershell
# Requisitos: Node.js 20+, Rust estable (rustup) y WebView2 (incluido en Windows 11)
cd frontend
npm install
npm run dev          # desarrollo con Tauri
npm run tauri build  # instalador NSIS en src-tauri/target/release/bundle/nsis/
```

En Linux solo se puede verificar el frontend (`npm run build`) y el núcleo
local con `node scripts/desktop-offline-check.mjs`; el `.exe` NSIS debe
generarse en Windows con WebView2. No hay firma de código configurada.

### Datos, copias y recuperación

- Datos en `%APPDATA%\co.entredias.vala\` (`vala.db`, `media/`, `thumbs/`, `backups/`). La desinstalación no borra esa carpeta.
- Copia de seguridad `.vala`: ZIP con `vala.db` + `media/` + `thumbs/` + `manifest.json` (versiones y checksums SHA-256). Se crea y restaura desde **Ajustes → Almacenamiento**; antes de restaurar se guarda una copia previa y, si la validación falla, no se toca ningún dato.
- Exportar/importar recuerdos usa JSON `vala-export` v1 (documentado en `docs/desktop-offline.md`); la importación combina, no reemplaza.
- Contraseñas con Argon2id en el núcleo Rust (el fallback TS usa PBKDF2-SHA256); el código de recuperación es de un solo uso y solo se guarda su hash. La contraseña protege el acceso en la app; los archivos en disco no están cifrados.
- Mensajes comprensibles para base dañada, migración fallida, disco lleno, archivo o copia inválidos y recuperación de cuenta. Detalle y matriz de aceptación en [docs/desktop-offline.md](docs/desktop-offline.md).

## Propósito
Diario digital personal inspirado en Notion. Cada mes reúne escritos, fotos, recuerdos, música, favoritos, aprendizajes, intenciones y una retrospectiva. La primera usuaria será Valentina; se prioriza privacidad, facilidad de uso y conservación de recuerdos por encima de métricas de productividad.

## Stack de referencia
| Área | Tecnología |
|---|---|
| Frontend | React, TypeScript, Vite, React Router |
| UI | Tailwind CSS, shadcn/ui, Lucide |
| Estado | TanStack Query, Zustand para audio; IndexedDB (Dexie) para cola local de cambios |
| Editor | BlockNote (editor de bloques elegido); validar licencia y APIs de extensiones |
| Audio | HTML5 Audio, Range Requests |
| Backend | Java 25 LTS, Spring Boot (versión mantenida compatible), Spring Security, Spring Data JPA |
| Persistencia | PostgreSQL (Neon), Flyway, JSONB para bloques del editor |
| Objetos | Cloudflare R2 privado, AWS SDK Java v2, URLs prefirmadas |
| Calidad | JUnit 5, Mockito, Testcontainers, Vitest, Playwright |
| Infraestructura | Docker, Docker Compose, GitHub Actions, GHCR |
| Hosting | Vercel frontend; Azure Container Apps Consumption backend; Render como alternativa |

React Grid Layout, dnd-kit, Motion y Recharts quedan disponibles para necesidades futuras; no son dependencias obligatorias del MVP. No se requiere MongoDB, Redis, Kafka ni microservicios.

## Arquitectura
Monolito modular con Clean Architecture donde aporte valor. Dependencias hacia dominio; adaptadores de infraestructura para persistencia y almacenamiento. API REST `/api/v1`, contratos OpenAPI antes de implementación.

```mermaid
flowchart LR
  UI[React / Vercel] -->|HTTPS REST| API[Spring Boot / Azure]
  API --> DB[(PostgreSQL / Neon)]
  API -->|S3 API| R2[(R2 privado)]
  UI -.->|URL prefirmada| R2
```

PostgreSQL conserva metadatos, referencias y documentos JSONB; R2 guarda binarios. Nunca guardar URL firmada como referencia permanente. Validar propiedad, tipo, tamaño y cuota; verificar subida antes de habilitar archivo. Eliminar objetos huérfanos mediante proceso controlado. Sesiones y CORS seguros, sin secretos en repositorio ni datos íntimos en logs. No se ofrece cifrado extremo a extremo en este alcance.

## Alcance MVP 1
Tablero mensual con estructura fija y título/portada editables, navegación temporal, diario por bloques, recuerdos fotográficos, playlists de archivos autorizados, favoritos, aprendizajes, objetivos mensuales y resumen mensual automático sin IA. Inicio guiado, vista anual de meses, secciones personalizadas de contenido libre, papelera de siete días y autosave con sincronización de cambios de texto tras reconexión. Soporte web responsive básico.

Fuera del MVP por defecto: tablero de arrastre libre, vídeos, cartas futuras, mapa emocional, vision board, resumen anual, IA, Spotify, notificaciones, PDF, colaboración, aplicación móvil nativa y modo offline integral. Cualquier incorporación se aprueba como cambio de alcance. Las copias y recuperación de datos sí son requisitos operativos iniciales.

## Especificaciones del MVP

- [SPEC-00 — Fundamentos técnicos](docs/specs/SPEC-00-fundamentos.md)
- [SPEC-01 — Autenticación y privacidad](docs/specs/SPEC-01-autenticacion.md)
- [SPEC-02 — Organización temporal y tablero mensual](docs/specs/SPEC-02-tablero.md)
- [SPEC-03 — Gestión multimedia](docs/specs/SPEC-03-multimedia.md)
- [SPEC-04 — Diario y recuerdos](docs/specs/SPEC-04-diario-recuerdos.md)
- [SPEC-05 — Música y playlist](docs/specs/SPEC-05-musica.md)
- [SPEC-06 — Favoritos y aprendizajes](docs/specs/SPEC-06-favoritos-aprendizajes.md)
- [SPEC-07 — Objetivos e intenciones](docs/specs/SPEC-07-objetivos.md)
- [SPEC-08 — Resumen mensual](docs/specs/SPEC-08-resumen.md)

## Flujo de desarrollo orientado a Specs
1. Leer preguntas con la usuaria y registrar respuestas y decisiones en cada spec.
2. Separar imprescindible de deseable; aprobar casos de uso y criterios de aceptación.
3. Definir contratos API, migraciones y escenarios Given/When/Then antes de implementar.
4. Crear rama `feature/spec-XX-descripcion`; trabajar por CU y usar pruebas primero cuando corresponda.
5. Implementar una vertical funcional (backend, frontend, integración), abrir PR hacia develop y ejecutar CI.
6. Demostrar a la usuaria, corregir y marcar caso aceptado. Solo cerrar spec cuando todos sus CU aprobados estén verificados.
7. Liberar MVP tras validación de todos los specs y prueba de recuperación.

Ejemplo de commit: `feat(spec04): CU-04-01 crear entrada de diario`. No confundir completar código con aceptación funcional.

## Convenciones preliminares de API
Recursos en plural; JSON camelCase; UUID; fechas ISO 8601; mes representado por año y número 1–12; zona horaria de usuario (inicialmente America/Bogota). Errores uniformes con Problem Details (RFC 9457) y código estable; 401 no autenticado, 404 para recurso privado ajeno/no existente, 409 conflicto, 422 validación semántica. Paginación en listados extensos. Definir idempotencia de operaciones reintentables y control de concurrencia en edición. No son contratos definitivos.

## Estructura objetivo
```text
frontend/             # aplicación React
backend/              # API Spring Boot
compose.yaml          # contenedores locales
.github/workflows/    # CI y publicación manual de imagen
docs/specs/           # especificaciones funcionales
docs/                # decisiones y seguimiento
```

## Despliegue y costes
Objetivo de coste bajo o cero para uso personal, no garantía. Vercel, Neon, R2 y Azure Consumption son opciones propuestas; confirmar cuotas, elegibilidad, región y cargos antes del alta. Configurar alertas de presupuesto (no son un límite duro), escalado a cero y límites de subida; vigilar logs, registros de contenedor y tráfico. Evitar ACR de pago si GHCR cumple las necesidades. Documentación oficial: [Neon](https://neon.com/pricing), [R2](https://developers.cloudflare.com/r2/pricing/), [Azure](https://azure.microsoft.com/pricing/details/container-apps/), [Vercel](https://vercel.com/pricing).

## Validación de lanzamiento
- Acceso privado y aislamiento comprobado con dos usuarios de prueba.
- Crear año con doce meses, escribir con foto, escuchar audio navegando, guardar favorito/aprendizaje, evaluar meta y consultar resumen.
- Recargar y acceder desde otro dispositivo sin perder contenido.
- Probar fallos de red, URL vencida, cuota y borrado referenciado.
- Restaurar copia de prueba; documentar operación y consentimiento para demos.

## Documentación de la entrega

- [Seguimiento](docs/seguimiento.md)
- [Contrato de la API](docs/contrato.md)
- [Decisiones](docs/decisiones.md)
- [Operación local y despliegue](docs/operacion.md)
