# Seguimiento del MVP

| Spec | Entrega local |
|---|---|
| 00 | Arranque Windows, PostgreSQL, migraciones Flyway, empaquetado de la web y la API, Docker, CI y copia/restauración |
| 01 | Registro con nombre, correo y contraseña, sesión privada, recuperación de un uso y aislamiento por propietario |
| 02 | Años y doce meses, portada y metadatos, editor de páginas, borradores y papelera de siete días |
| 03 | Fotos y audio privados, cuota por cuenta, lectura parcial, persistencia local y adaptador R2 |
| 04 | Escribir y pegar texto, intercalar fotos y elegir las fotos destacadas del mes |
| 05 | Playlist por mes y reproductor que persiste durante la navegación |
| 06 | Favoritos por categoría y notas de aprendizajes |
| 07 | Intenciones con seguimiento y evaluación |
| 08 | Resumen determinista a partir de las fichas activas del mes |
| 10 | Tema claro/oscuro local con toggle en el crumb, arranque sin parpadeo y editor sincronizado |

La versión 1.0.2 ajusta el acceso de escritorio: el registro con una cuenta ya creada cambia a inicio de sesión conservando el correo, el login distingue credenciales incorrectas y ya no aplica el bloqueo de diez minutos, por lo que se puede reintentar sin límite.

La verificación local usa datos ficticios y PostgreSQL real. El despliegue público y la validación de la experiencia por Valentina quedan pendientes.

La auditoría del 5 de diciembre distingue los flujos verificados, las pruebas con almacenamiento simulado y los requisitos operativos abiertos. [Auditoría técnica](AUDIT.md) · [Plan y evidencia de aceptación](IMPLEMENTATION_PLAN.md)

Vala incorpora la apertura de marca, consultas ligeras del tablero, rangos de audio desde PostgreSQL y mantenimiento ejecutable como trabajo independiente. La verificación local incluye contenedor, proxy HTTPS y restauración entre dos buckets S3 de prueba.
