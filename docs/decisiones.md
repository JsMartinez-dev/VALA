# Registro de decisiones

| ID      | Decisión                                           | Estado                                                |
| ------- | -------------------------------------------------- | ----------------------------------------------------- |
| ADR-001 | Monolito modular, Java 25 LTS / Spring Boot         | Stack aceptado; detalles pendientes                   |
| ADR-002 | PostgreSQL Neon + R2 privado                       | Stack aceptado; cuotas por verificar                  |
| ADR-003 | BlockNote + JSONB                                  | Selección tecnológica solicitada                      |
| ADR-004 | React TS + Vite, Tailwind, TanStack Query, Zustand | Stack propuesto                                       |
| ADR-005 | Azure Consumption + Vercel + GHCR                  | Propuesto, no garantía de gratuidad                   |
| ADR-006 | Papelera 7 días                                    | Requisito confirmado; purga y referencias por validar |
| ADR-007 | Autosave y sincronización al reconectar            | Confirmado; IndexedDB/Dexie y concurrencia propuestos |
| ADR-008 | Layout fijo según Stitch                           | Implementado según referencia Stitch local                       |
| ADR-009 | Resumen mensual sin IA                             | Confirmado; detalle SPEC-08                           |
| ADR-010 | Borrado de tablero conservando identidad temporal  | Propuesta técnica por validar                         |
| ADR-011 | Tema claro/oscuro con preferencia local (`vala-theme`) | Implementado; validado visualmente y con pruebas   |
| ADR-012 | Acceso local: una sola cuenta por dispositivo, reintentos de contraseña sin bloqueo temporal y mensajes que dirigen a iniciar sesión o recuperar | Implementado en 1.0.2; pruebas de acceso en Chromium |

Referencias: https://www.blocknotejs.org/ · https://dexie.org/ · https://tanstack.com/query/latest · https://zustand.docs.pmnd.rs/ · https://developers.cloudflare.com/r2/.

## Decisiones de implementación delegadas

El diario admite varias entradas al día. Las fotos se intercalan en BlockNote y se destacan en el mes por selección manual. La instancia local usa PostgreSQL también para los binarios, para que una copia incluya el diario completo. El adaptador remoto usa R2 con una URL temporal tras comprobar la propiedad. Los datos reales quedan fuera del repositorio.
