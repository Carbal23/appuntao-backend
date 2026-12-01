# Backoffice

Herramienta interna del equipo de APPUNTAO para dar soporte y operar la plataforma. La usan las cuentas con rol de plataforma `ADMIN`, no los tenderos.

Esta sección va aparte de [`docs/modulos/`](../modulos/) porque el backoffice no es un módulo de la app: tiene su propio login, sus propias reglas de auditoría y su propio frontend.

## Documentos

| Documento | Contenido | Estado |
| --- | --- | --- |
| [Etapa 1: soporte](etapa-1.md) | Pantallas, endpoints, modelos, reglas y pruebas de la primera etapa | Hecha, falta probarla |
| [Etapa 2: documentos legales](etapa-2.md) | Publicar y cancelar versiones de los documentos legales desde una pantalla | Hecha, falta probarla |

## Decisiones generales (2026-11-28)

| Tema | Decisión | Por qué |
| --- | --- | --- |
| Arquitectura | Módulo `src/admin/` dentro de este backend, con rutas `/api/admin/*`. Usa los services que ya existen (`account-lifecycle`, `users`, `auth`…) y no escribe en la base por su cuenta | El equipo es pequeño: un servicio aparte costaría más (despliegue, base, autenticación duplicada) de lo que aporta. Reusar los services garantiza que el backoffice cumple las mismas reglas que la app |
| Permisos | Un permiso por ruta, con un decorador. Hoy `ADMIN` tiene todos | Permite agregar después un rol `SUPPORT` con menos permisos sin tocar cada ruta |
| Login | Propio: `POST /api/admin/auth/login`. Mismas cuentas que la app, pero solo entra un `ADMIN` | No hace falta otra tabla de usuarios, y quien no es `ADMIN` no puede saber que existe el backoffice |
| Tokens | El JWT lleva `aud: backoffice`. Los tokens de la app no sirven en el backoffice y al revés | Un token robado de la app no da acceso al backoffice |
| Sesión | Access token de 15 min en memoria del navegador; refresh token de 8 h en una cookie `httpOnly`, con la misma rotación y detección de reutilización de la app | El JavaScript de la página nunca puede leer el refresh token. 8 h cubren una jornada |
| Auditoría | Tabla nueva `AdminAuditLog`, aparte de `AuditLog`. Solo inserción, no se borra con la purga de negocios ni con la anonimización, guarda motivo, objetivo, IP y navegador, y registra también las consultas de datos personales | La Ley 1581 exige poder demostrar quién accedió a datos personales y para qué. `AuditLog` se borra con el negocio, así que no sirve para esto |
| Solicitudes de datos | Tabla nueva `DataRequest` para las solicitudes de la Ley 1581: tipo, estado, quién pidió, quién atendió, fechas | Hoy no hay dónde llevar el registro ni los plazos de respuesta |
| Frontend | Repo nuevo `appuntao-backoffice`: React, Vite, TypeScript, React Router, TanStack Query y Mantine | Mantine trae tablas, formularios y modales listos. El repo tiene su propio README |
| Página pública | La página para pedir la eliminación de la cuenta (la exige Google Play) vive en el mismo repo, como ruta abierta | Un solo frontend web que desplegar |
| Entornos | Local y QA, como el backend. El hosting del frontend se define después (posiblemente Vercel en el dominio que ya tienen) | — |
| 2FA | TOTP para las cuentas `ADMIN`, **antes de production**. No entra en la etapa 1 | — |

## Etapas

| Etapa | Qué incluye |
| --- | --- |
| **1. Soporte** | Buscar a una persona por correo, celular o documento; ver su estado, sus negocios y sus eventos de seguridad; desactivar y reactivar la cuenta; corregir correo, celular y documento; cerrar sesiones; solicitudes de datos y página pública de eliminación. Ver [etapa-1.md](etapa-1.md) |
| **2. Documentos legales** | Ver el catálogo y la aceptación de cada documento, revisar y publicar versiones (de una vez o programadas) y cancelar las programadas, en lugar del script `legal:publish`. Ver [etapa-2.md](etapa-2.md) |
| 3. Métricas y alertas | Métricas de uso y alertas de abuso, calculadas en una tarea diaria |
| 4. Negocios | Soporte a negocios en solo lectura y casos excepcionales |
