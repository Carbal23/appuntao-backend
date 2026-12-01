# Backoffice, etapa 1: soporte

**Estado:** backend y frontend completos en `feature/backoffice-admin` (2026-11-30); falta probarlos en el navegador. La primera parte (migración y sesión del backoffice) ya está en development (develop 80801e0); el resto sigue solo en la rama hasta que se pruebe.
**Código previsto:** `src/admin/` (backend) y el repo `appuntao-backoffice` (frontend).
**Rama:** `feature/backoffice-admin`.

Las decisiones generales (arquitectura, sesión, auditoría, stack) están en el [README del backoffice](README.md). Este documento baja esas decisiones al detalle de la etapa 1.

## Objetivo

Que el equipo pueda atender a una persona que escribe a soporte sin tocar la base de datos a mano, y que cada cosa que hace quede registrada.

**Hace:**
- Iniciar sesión en el backoffice, solo con una cuenta `ADMIN`.
- Buscar a una persona por correo, celular, documento o id.
- Ver su ficha: datos, estado de la cuenta, negocios, sesiones abiertas, aceptaciones legales, eventos de seguridad, solicitudes de datos y lo que otros `ADMIN` hicieron con ella.
- Desactivar y reactivar la cuenta.
- Corregir el correo, el celular y el documento.
- Cerrar todas las sesiones de la app de esa persona.
- Programar la eliminación de una cuenta cuando la pide por un canal de soporte.
- Registrar y atender las solicitudes de datos de la Ley 1581, con su plazo.
- Página pública para pedir la eliminación de la cuenta sin entrar a la app.

**No hace (queda para otras etapas o fuera del alcance):**
- Ver deudas, pagos ni clientes de un negocio: etapa 4.
- Publicar documentos legales: [etapa 2](etapa-2.md).
- Métricas y alertas: etapa 3.
- Dar o quitar el rol `ADMIN` desde una pantalla: se hace con un script (ver [Crear el primer ADMIN](#crear-el-primer-admin)).
- Cambiar nombres de la persona: los cambia ella desde la app.
- Cambiar la contraseña de otra persona: la recupera ella con el código al correo.
- Exportar los datos de una persona para responder una consulta: queda pendiente (ver [Pendientes](#pendientes)).
- 2FA para el `ADMIN`: antes de production, no en esta etapa.

## Permisos

Cada ruta de `/api/admin/*` declara el permiso que necesita con un decorador (`@AdminPermission(...)`). Un guard comprueba que el token sea del backoffice, que la cuenta siga siendo `ADMIN` y activa (se lee de la base en cada petición, como en la app) y que el rol tenga el permiso.

| Permiso | Qué permite |
| --- | --- |
| `people:read` | Buscar personas, ver la ficha y los eventos de seguridad |
| `people:update` | Corregir correo, celular y documento |
| `people:status` | Desactivar, reactivar y programar la eliminación |
| `people:sessions` | Cerrar las sesiones de la app |
| `data-requests:read` | Ver las solicitudes de datos |
| `data-requests:manage` | Registrar, tomar, resolver y rechazar solicitudes |

Hoy `ADMIN` tiene todos. El mapa rol → permisos vive en código (`src/admin/admin-permissions.ts`). Agregar `SUPPORT` después es agregar un valor al enum `Role` y una línea al mapa.

**Ningún `ADMIN` puede actuar sobre otra cuenta `ADMIN` ni sobre la suya** desde el backoffice (desactivar, corregir, cerrar sesiones, eliminar): responde 403. Sí puede ver su ficha. Así nadie se queda fuera por error y una cuenta `ADMIN` comprometida no puede sacar a las demás.

## Sesión del backoffice

### Tokens

| | Access token | Refresh token |
| --- | --- | --- |
| Formato | JWT firmado con `JWT_SECRET`; payload `{ sub, role, aud: 'backoffice' }` | `<userId>.<128 hex>`, igual que en la app |
| Duración | `ADMIN_JWT_EXPIRES_IN` (por defecto `15m`) | `ADMIN_REFRESH_TOKEN_HOURS` (por defecto 8 h), **contadas desde el login**: renovar no extiende el plazo |
| Dónde vive en el navegador | En memoria (una variable del frontend). Nunca en `localStorage` | Cookie `appuntao_admin_rt`: `httpOnly`, `Secure` (salvo en local), `Path=/api/admin/auth` |
| En el servidor | No se guarda | Hash SHA-256 en `RefreshToken`, con `audience = BACKOFFICE` |

- **Los tokens no se cruzan.** Los tokens de la app pasan a llevar `aud: 'app'`. `JwtStrategy` (la de la app) rechaza los que traen `aud: 'backoffice'`; la estrategia nueva `AdminJwtStrategy` solo acepta `aud: 'backoffice'`. Mientras quedan tokens de la app emitidos antes del cambio (sin `aud`), la app los acepta; pasado `JWT_EXPIRES_IN` ya no queda ninguno.
- **Los refresh tokens tampoco.** `RefreshToken` gana la columna `audience` (`APP` por defecto, `BACKOFFICE`). `/api/auth/refresh` y `/api/auth/logout` solo encuentran tokens `APP`; los de `/api/admin/auth/*` solo `BACKOFFICE`.
- **Misma rotación que la app:** cada refresh invalida el anterior; reutilizar uno ya rotado (pasados 30 s) cierra la familia y registra `REFRESH_TOKEN_REUSED`. La lógica se comparte con `AuthService`, no se copia.
- **Al recargar la página** el access token se pierde. El frontend llama a `POST /api/admin/auth/refresh`, que con la cookie entrega uno nuevo. Si la cookie venció, va al login.
- Cambiar la contraseña, recuperarla o que otro desactive la cuenta cierra también las sesiones del backoffice, porque esos flujos ya borran todos los `RefreshToken` del usuario.

### Login

```mermaid
sequenceDiagram
    participant Web as Backoffice (navegador)
    participant API
    participant DB
    Web->>API: POST /api/admin/auth/login { email, password }
    API->>API: Origen permitido + límite 5/min por IP + correo
    API->>DB: Buscar la cuenta por correo, comparar contraseña
    alt Contraseña mal, no es ADMIN o cuenta no activa
        API->>DB: AuthLog BACKOFFICE_LOGIN_FAILED (motivo)
        API-->>Web: 401 "Credenciales inválidas"
    else OK
        API->>DB: RefreshToken (BACKOFFICE, vence en 8 h)
        API->>DB: AuthLog BACKOFFICE_LOGIN_SUCCESS
        API-->>Web: 201 { accessToken, admin } + Set-Cookie appuntao_admin_rt
    end
```

1. Solo con **correo** (no celular ni documento): las cuentas `ADMIN` son pocas y todas tienen correo.
2. Reusa la comparación de contraseña de la app (`validateCredentials`), con el mismo tiempo de respuesta exista o no la cuenta.
3. **Todos los rechazos responden lo mismo** (401 "Credenciales inválidas"): contraseña equivocada, cuenta que no es `ADMIN`, cuenta desactivada o con eliminación pendiente. Quien no es `ADMIN` no se entera de que el backoffice existe ni de que su contraseña era correcta. El motivo real queda en `AuthLog` (`INVALID_CREDENTIALS`, `NOT_ADMIN`, `ACCOUNT_*`).
4. Si el entorno exige el correo verificado y la cuenta no lo ha hecho, también 401 (en el backoffice no se envía el código: la cuenta debe verificar el correo desde la app).
5. No devuelve documentos legales pendientes: el backoffice no es un uso de la app.

### Origen y cookies

- **`CORS_ORIGINS`** (lista separada por comas) reemplaza a `enableCors()` abierto. Solo esos orígenes reciben respuestas con `credentials`. La app nativa no envía `Origin` y no se ve afectada. Si la variable está vacía, se mantiene el comportamiento actual (útil en local con Swagger).
- **Protección contra CSRF:** en login, refresh y logout del backoffice, si la petición trae el header `Origin` tiene que estar en `CORS_ORIGINS`; si no, 403. Un navegador siempre envía `Origin` en un POST, así que un sitio ajeno no puede usar la cookie. Sin `Origin` la petición no viene de un navegador (curl, pruebas) y no hay cookie ajena que abusar. Las demás rutas de `/api/admin/*` usan el access token en `Authorization`, que un sitio ajeno no puede poner.
- **El backoffice y la API deben quedar en el mismo sitio** (mismo dominio registrable). Si el frontend está en `*.vercel.app` y la API en `*.onrender.com`, la cookie es "de terceros" y Safari y Firefox la bloquean: la sesión no sobreviviría a una recarga. Hay dos formas de resolverlo:
  - **Proxy (recomendada):** el frontend reenvía `/api/*` a Render (rewrites de Vercel; en local, el proxy de Vite). Para el navegador todo es el mismo origen: no hace falta CORS y la cookie es `SameSite=Strict`.
  - **Subdominios:** API en `api-qa.<dominio>` (dominio propio en Render) y backoffice en `backoffice-qa.<dominio>`. La cookie es `SameSite=Lax`.
- `ADMIN_COOKIE_SAMESITE` (`strict` por defecto, `lax` o `none`) permite ajustar según cuál se elija.

## Pantallas

El frontend (repo `appuntao-backoffice`) tiene estas pantallas. Todas, salvo el login y la página pública, exigen sesión.

### 1. Login (`/login`)

Correo y contraseña. Un solo mensaje de error para todo. Tras 5 intentos en un minuto, el mensaje de "intenta en un minuto" (429).

### 2. Buscar persona (`/personas`)

- Un solo campo: correo, celular, documento o id. El backend detecta qué es y lo normaliza igual que el login (`300 123 4567` → `3001234567`, `1.032.876.361` → `1032876361`).
- **Busca coincidencias exactas**, no parciales: el backoffice no sirve para recorrer la base de personas.
- Resultado: hasta 10 filas con nombre, correo, celular, documento, estado de la cuenta y qué dato coincidió. Un mismo número puede ser el celular de una persona y el documento de otra: salen las dos.
- Clic en una fila → ficha.

### 3. Ficha de la persona (`/personas/:id`)

Encabezado con el nombre, el estado (etiqueta de color) y los botones de acción. Debajo, pestañas:

| Pestaña | Qué muestra |
| --- | --- |
| Resumen | Datos (correo, celular, documento, fecha de registro, correo verificado o no), estado con sus fechas (desactivada por quién, eliminación programada para cuándo, anonimizada cuándo), último login |
| Negocios | Negocios de los que es dueña (con estado y número de miembros y clientes), negocios donde trabaja (con su rol) y negocios donde es cliente (solo el nombre del negocio). Sin montos ni deudas: eso es la etapa 4 |
| Seguridad | Sesiones abiertas de la app (dispositivo, desde cuándo, último uso) y eventos de `AuthLog`, paginados y filtrables por tipo, con IP y navegador |
| Legal | Documentos aceptados, versión, fecha y si están revocados |
| Solicitudes | Sus solicitudes de datos (`DataRequest`), con estado y plazo |
| Historial | Lo que los `ADMIN` hicieron o consultaron sobre esta persona (`AdminAuditLog`) |

**Acciones** (botones; cada uno abre un modal que pide el **motivo**, obligatorio):

| Acción | Cuándo aparece |
| --- | --- |
| Corregir datos | La cuenta no está anonimizada. El modal muestra correo, celular, tipo y número de documento editables |
| Cerrar sesiones | Tiene sesiones abiertas |
| Desactivar | Está activa, o desactivada por ella misma, o con eliminación pendiente |
| Reactivar | Está desactivada y no tiene una eliminación pendiente |
| Programar eliminación | No está anonimizada ni con eliminación pendiente. Exige elegir la solicitud de datos de tipo eliminación que la respalda, y muestra antes lo que va a pasar (negocios que se cierran, clientes y saldo por cobrar), igual que la app |

En las fichas de cuentas `ADMIN` no aparece ninguna acción.

### 4. Solicitudes de datos (`/solicitudes`)

- Tabla con número de radicado, tipo, persona (o el contacto, si no se identificó), canal, estado, responsable y **plazo**, ordenada por plazo. Las vencidas o a 2 días hábiles de vencer, resaltadas.
- Filtros: estado, tipo, "asignadas a mí".
- Botón **Registrar solicitud**, para las que llegan por correo, teléfono u otro canal: tipo, canal, persona (se busca como en la pantalla 2) o datos de contacto, y descripción.

### 5. Detalle de la solicitud (`/solicitudes/:id`)

Datos de la solicitud, cómo se verificó la identidad, historial y acciones según el estado: **Tomar** (queda asignada a quien la toma), **Resolver** (texto obligatorio de lo que se hizo), **Rechazar** (motivo obligatorio). Si tiene persona, enlace a su ficha.

### 6. Página pública: eliminar la cuenta (`/eliminar-cuenta`)

Ruta abierta, sin sesión. Es la URL que se declara en Google Play.

1. Explica qué pasa al eliminar la cuenta: 15 días para arrepentirse iniciando sesión, los negocios de los que es dueña se cierran, los registros que los negocios tienen de ella como cliente se conservan porque son del negocio, y que también puede hacerlo desde la app.
2. Pide el **correo** de la cuenta y una casilla "Entiendo que mis negocios se cerrarán".
3. Pide el **código de 6 dígitos** que llega a ese correo.
4. Confirma con la fecha en que se eliminará.

Si la persona ya no tiene acceso a su correo, la página indica el correo de soporte: esa solicitud se registra a mano (pantalla 4) y se verifica la identidad por otro medio.

## Endpoints

Todas las rutas de `/api/admin/*`, salvo login, refresh y logout, exigen `Authorization: Bearer <access token del backoffice>`.

### Sesión

| Método | Ruta | Entrada | Qué hace |
| --- | --- | --- | --- |
| `POST` | `/api/admin/auth/login` | Body: `email`, `password` | Inicia sesión. Responde `{ accessToken, accessTokenExpiresIn, admin }` y pone la cookie. 5 por minuto por IP + correo |
| `POST` | `/api/admin/auth/refresh` | Cookie | Rota el refresh token y entrega un access token nuevo |
| `POST` | `/api/admin/auth/logout` | Cookie | Cierra la sesión del backoffice y borra la cookie. Siempre 200 |
| `GET` | `/api/admin/auth/me` | — | La cuenta `ADMIN` actual y sus permisos (para que el frontend muestre u oculte botones) |

### Personas

| Método | Ruta | Permiso | Entrada | Qué hace |
| --- | --- | --- | --- | --- |
| `GET` | `/api/admin/users/search` | `people:read` | Query: `q` | Busca por coincidencia exacta. Hasta 10 resultados |
| `GET` | `/api/admin/users/:id` | `people:read` | — | Ficha: datos, estado, negocios, sesiones, aceptaciones legales y solicitudes |
| `GET` | `/api/admin/users/:id/auth-events` | `people:read` | Query: `page`, `limit`, `event?` | Eventos de `AuthLog`, del más reciente al más viejo |
| `GET` | `/api/admin/users/:id/admin-log` | `people:read` | Query: `page`, `limit` | `AdminAuditLog` sobre esta persona |
| `GET` | `/api/admin/users/:id/deletion-preview` | `people:status` | — | Lo mismo que `GET /users/me/deletion-preview`, para otra persona |
| `PATCH` | `/api/admin/users/:id/contact` | `people:update` | Body: `email?`, `phone?`, `documentType?`, `documentNumber?`, `reason`, `dataRequestId?` | Corrige los datos |
| `POST` | `/api/admin/users/:id/sessions/revoke` | `people:sessions` | Body: `reason` | Cierra todas sus sesiones de la app |
| `POST` | `/api/admin/users/:id/deactivate` | `people:status` | Body: `reason`, `dataRequestId?` | Desactiva la cuenta |
| `POST` | `/api/admin/users/:id/reactivate` | `people:status` | Body: `reason`, `dataRequestId?` | Reactiva la cuenta |
| `POST` | `/api/admin/users/:id/deletion` | `people:status` | Body: `reason`, `dataRequestId`, `acknowledgeBusinessClosure?` | Programa la eliminación |

La ficha (`GET /api/admin/users/:id`) responde:

```json
{
  "user": {
    "id": "…", "firstName": "Ana", "lastName": "Pérez", "role": "USER",
    "email": "ana@correo.com", "emailVerifiedAt": "2026-11-20T…",
    "phone": "3001234567", "documentType": "CC", "documentNumber": "1032876361",
    "createdAt": "2026-10-01T…"
  },
  "state": {
    "code": "ACTIVE",
    "inactivatedAt": null, "inactivatedBy": null,
    "deletionRequestedAt": null, "deletionScheduledAt": null, "anonymizedAt": null
  },
  "lastLogin": { "at": "2026-11-27T…", "ipAddress": "…", "deviceName": "Moto G" },
  "businesses": {
    "owned": [{ "id": "…", "name": "Tienda Ana", "inactivatedAt": null, "members": 3, "clients": 41 }],
    "member": [{ "id": "…", "name": "Panadería Luis", "role": "CASHIER", "inactivatedAt": null }],
    "client": [{ "businessId": "…", "businessName": "Droguería Centro" }]
  },
  "sessions": [{ "familyId": "…", "deviceName": "Moto G", "deviceInfo": "…", "startedAt": "…", "lastUsedAt": "…", "expiresAt": "…" }],
  "consents": [{ "type": "PRIVACY_POLICY", "version": "2026-10", "acceptedAt": "…", "revokedAt": null }],
  "dataRequests": [{ "id": "…", "number": 12, "type": "DELETION", "status": "OPEN", "dueAt": "…" }]
}
```

`state.code` es uno de `ACTIVE`, `DEACTIVATED` (la desactivó ella), `DISABLED` (la desactivó un `ADMIN`), `DELETION_PENDING` o `ANONYMIZED`. Sale de `AccountLifecycleService.loginState` más `anonymizedAt`.

### Solicitudes de datos

| Método | Ruta | Permiso | Entrada | Qué hace |
| --- | --- | --- | --- | --- |
| `GET` | `/api/admin/data-requests` | `data-requests:read` | Query: `status?`, `type?`, `assignedToMe?`, `page`, `limit` | Lista, ordenada por plazo |
| `GET` | `/api/admin/data-requests/:id` | `data-requests:read` | — | Detalle |
| `POST` | `/api/admin/data-requests` | `data-requests:manage` | Body: `type`, `channel`, `userId?`, `contactEmail?`, `contactPhone?`, `requesterName?`, `description`, `identityVerification` | Registra una solicitud que llegó por otro canal |
| `POST` | `/api/admin/data-requests/:id/assign` | `data-requests:manage` | — | La toma: queda `IN_PROGRESS` y asignada a quien la toma |
| `POST` | `/api/admin/data-requests/:id/resolve` | `data-requests:manage` | Body: `resolution` | La cierra como resuelta |
| `POST` | `/api/admin/data-requests/:id/reject` | `data-requests:manage` | Body: `resolution` | La cierra como rechazada (por ejemplo, no se pudo verificar la identidad) |

### Página pública

Sin sesión. Las dos responden siempre el mismo mensaje cuando el correo no tiene cuenta, para no delatar qué correos están registrados.

| Método | Ruta | Entrada | Qué hace |
| --- | --- | --- | --- |
| `POST` | `/api/public/account-deletion/request` | Body: `email` | Si el correo es de una cuenta, le envía un código. Responde 200 igual exista o no |
| `POST` | `/api/public/account-deletion/confirm` | Body: `email`, `code`, `acknowledgeBusinessClosure?` | Con el código correcto, programa la eliminación y responde `{ result: 'SCHEDULED', deletionScheduledAt, message }`. Si la cuenta la desactivó soporte o es del equipo, la deja para el equipo: `{ result: 'RECEIVED', number, message }` |

## Modelos

### `AdminAuditLog` (nuevo)

```prisma
model AdminAuditLog {
  id            String      @id @default(uuid())
  adminId       String?
  action        AdminAction
  targetUserId  String?
  dataRequestId String?
  reason        String?
  meta          Json?
  ipAddress     String?
  userAgent     String?
  createdAt     DateTime    @default(now())

  @@index([targetUserId, createdAt])
  @@index([adminId, createdAt])
  @@index([createdAt])
}

enum AdminAction {
  USER_SEARCHED
  USER_VIEWED
  USER_AUTH_EVENTS_VIEWED
  USER_CONTACT_UPDATED
  USER_SESSIONS_REVOKED
  USER_DEACTIVATED
  USER_REACTIVATED
  USER_DELETION_SCHEDULED
  DATA_REQUEST_CREATED
  DATA_REQUEST_VIEWED
  DATA_REQUEST_ASSIGNED
  DATA_REQUEST_RESOLVED
  DATA_REQUEST_REJECTED
  ADMIN_ROLE_GRANTED
  ADMIN_ROLE_REVOKED
}
```

| Campo | Qué guarda |
| --- | --- |
| `adminId` | Quién lo hizo. Vacío solo en lo que hace el script de roles. **No es una relación**, como en `AuditLog`: el registro se conserva aunque la cuenta se anonimice |
| `targetUserId` | Sobre quién. Tampoco es relación |
| `reason` | El motivo escrito por el `ADMIN`. Obligatorio en las acciones que cambian algo |
| `meta` | Detalle de la acción. En una corrección, el valor anterior y el nuevo de cada campo que cambió. En una búsqueda, lo que se buscó y cuántos resultados hubo |
| `ipAddress`, `userAgent` | De la petición del `ADMIN` |

Reglas:
- **Solo inserción.** El service solo tiene `record()`. Además, la migración crea un trigger que rechaza `UPDATE` y `DELETE` sobre la tabla, para que ni un script ni un error de código puedan cambiar el historial. (`TRUNCATE` no dispara el trigger, así que las pruebas pueden limpiar la tabla.)
- **No se borra** con la purga de negocios, la anonimización ni la retención de `AuthLog`.
- Las acciones que cambian algo se registran **en la misma transacción** que el cambio: si falla una, no queda la otra.
- Las consultas (`USER_SEARCHED`, `USER_VIEWED`, `USER_AUTH_EVENTS_VIEWED`, `DATA_REQUEST_VIEWED`) se registran al responder, sin motivo. `USER_AUTH_EVENTS_VIEWED` se registra solo al pedir la primera página, para no llenar la tabla al paginar.

### `DataRequest` (nuevo)

```prisma
model DataRequest {
  id                   String             @id @default(uuid())
  number               Int                @unique @default(autoincrement())
  type                 DataRequestType
  status               DataRequestStatus
  channel              DataRequestChannel
  userId               String?
  contactEmail         String?
  contactPhone         String?
  requesterName        String?
  description          String?
  identityVerification String?
  verifiedAt           DateTime?
  codeHash             String?
  codeExpiresAt        DateTime?
  codeAttempts         Int                @default(0)
  createdById          String?
  assignedToId         String?
  resolution           String?
  dueAt                DateTime?
  resolvedAt           DateTime?
  createdAt            DateTime           @default(now())
  updatedAt            DateTime           @updatedAt

  @@index([status, dueAt])
  @@index([userId])
  @@index([contactEmail, status])
}

enum DataRequestType {
  ACCESS
  RECTIFICATION
  DELETION
  REVOCATION
  OTHER
}

enum DataRequestStatus {
  PENDING_VERIFICATION
  OPEN
  IN_PROGRESS
  RESOLVED
  REJECTED
}

enum DataRequestChannel {
  WEB_FORM
  EMAIL
  PHONE
  OTHER
}
```

| Campo | Qué guarda |
| --- | --- |
| `number` | Número de radicado, el que se le da a la persona |
| `type` | `ACCESS`: consulta (qué datos tenemos). `RECTIFICATION`: corregir o actualizar. `DELETION`: suprimir. `REVOCATION`: retirar la autorización. `OTHER`: cualquier otro reclamo |
| `userId` | La cuenta a la que se refiere, si se identificó. No es relación: se conserva si la cuenta se anonimiza |
| `identityVerification` | Cómo se comprobó que quien pide es el titular: `"Código al correo de la cuenta"` en la web; texto libre en las que se registran a mano |
| `codeHash`, `codeExpiresAt`, `codeAttempts` | Solo para la página pública: el código al correo, con las mismas reglas que la recuperación de contraseña. Se vacían al verificar |
| `createdById` | El `ADMIN` que la registró. Vacío si llegó por la web |
| `dueAt` | Plazo legal de respuesta (ver [Plazos](#plazos-de-respuesta)) |

### Cambios en modelos que ya existen

| Modelo | Cambio |
| --- | --- |
| `User` | Columna `tokensValidAfter DateTime?`: los access tokens emitidos antes de esa hora no sirven |
| `RefreshToken` | Columna `audience RefreshTokenAudience @default(APP)` (enum `APP`, `BACKOFFICE`) e índice `(userId, audience)`. Los tokens existentes quedan como `APP` |
| `AuthLogEvent` | Valores nuevos `BACKOFFICE_LOGIN_SUCCESS`, `BACKOFFICE_LOGIN_FAILED`, `BACKOFFICE_LOGOUT` |
| `AuthLogReason` (código, no base) | Valores nuevos `NOT_ADMIN` y `BY_WEB_FORM` |

Todo va en una sola migración. No modifica datos existentes salvo el valor por defecto de `audience`.

## Reglas

### Corregir datos

- Usa la lógica de `UsersService.update` para un `ADMIN`: mismas validaciones y normalización que el registro, la pareja tipo-número del documento se valida como queda guardada, ningún campo se puede vaciar y un correo o celular que ya es de otra cuenta responde 400 diciendo cuál.
- Si cambia el correo, queda sin verificar (`emailVerifiedAt: null`, como hoy) y se envía un aviso **al correo anterior y al nuevo**: "Soporte cambió el correo de tu cuenta". Si la persona no lo pidió, se entera.
- No cierra las sesiones por su cuenta. Si el caso es una cuenta robada, el `ADMIN` usa además "Cerrar sesiones".
- No se puede en una cuenta anonimizada (400) ni en una `ADMIN` (403).
- `AdminAuditLog` guarda el valor anterior y el nuevo de cada campo que cambió. Si nada cambió, responde 400 y no registra nada.

### Cerrar sesiones

- Borra todos los `RefreshToken` de la app (`audience = APP`) y registra `LOGOUT_ALL_DEVICES` con motivo `BY_ADMIN` en `AuthLog`.
- Marca `User.tokensValidAfter` con la hora actual: el access token que la persona tenga en uso deja de servir en la siguiente petición, sin esperar a que venza.

### Desactivar y reactivar

- Usa `deactivateByAdmin` y `reactivateByAdmin` de `account-lifecycle`, que ya existen: desactivar cierra todas las sesiones y detiene una eliminación pendiente; reactivar no sirve si la persona pidió eliminar la cuenta, porque solo ella puede cancelarlo.
- Lo nuevo es el motivo obligatorio, el registro en `AdminAuditLog` y la prohibición sobre cuentas `ADMIN`.

### Programar la eliminación

Para quien la pide por correo, teléfono u otro canal y no puede hacerlo desde la app ni desde la página pública.

- Exige una `DataRequest` de tipo `DELETION` de esa persona, con la identidad verificada, en estado `OPEN` o `IN_PROGRESS`. Al programarla, la solicitud queda `RESOLVED`.
- Hace lo mismo que `POST /users/me/deletion`: 15 días de gracia, cierra las sesiones, a los 15 días se anonimiza y sus negocios se cierran. Si es dueña de negocios activos, exige `acknowledgeBusinessClosure: true`, que el `ADMIN` marca después de confirmarlo con la persona.
- La persona puede cancelarla iniciando sesión en la app dentro del plazo, como siempre.
- Se refactoriza `AccountLifecycleService.requestDeletion` para separar la confirmación (contraseña, código o `ADMIN`) del trabajo, que queda en un método compartido. `AuthLog` registra `ACCOUNT_DELETION_REQUESTED` con motivo `BY_ADMIN` o `BY_WEB_FORM`.

### Solicitudes de datos

| Estado | Cómo se llega | A dónde puede pasar |
| --- | --- | --- |
| `PENDING_VERIFICATION` | La página pública envió el código | `OPEN` o `RESOLVED` al verificar el código. Si no se verifica en 7 días, la tarea diaria la borra |
| `OPEN` | Un `ADMIN` la registró, o llegó por la web y no se pudo atender sola | `IN_PROGRESS`, `RESOLVED`, `REJECTED` |
| `IN_PROGRESS` | Un `ADMIN` la tomó | `RESOLVED`, `REJECTED` |
| `RESOLVED`, `REJECTED` | Final | — |

- Resolver y rechazar exigen el texto de `resolution`. Por ahora la respuesta a la persona se envía por fuera (correo de soporte); la solicitud guarda qué se respondió.
- Tomar una que ya tiene responsable la reasigna a quien la toma, y queda en el historial.
- `ACCESS`, `RECTIFICATION`, `REVOCATION` y `OTHER` se atienden con las acciones de la ficha o por fuera, y se cierran a mano. Solo `DELETION` tiene una acción ligada (programar la eliminación).

### Plazos de respuesta

La Ley 1581 (artículos 14 y 15) da **10 días hábiles** para responder una consulta y **15 días hábiles** para un reclamo (corregir, suprimir, revocar).

| Tipo | Plazo |
| --- | --- |
| `ACCESS` | 10 días hábiles |
| `RECTIFICATION`, `DELETION`, `REVOCATION`, `OTHER` | 15 días hábiles |

`dueAt` se calcula al pasar a `OPEN`, contando de lunes a viernes **sin descontar festivos**. Así la fecha que se muestra queda igual o antes que el plazo legal real, nunca después. Las prórrogas que permite la ley no se manejan en esta etapa.

### Página pública de eliminación

```mermaid
sequenceDiagram
    participant P as Persona (navegador)
    participant API
    participant DB
    participant Resend
    P->>API: POST /public/account-deletion/request { email }
    API-->>P: 200 "Si el correo tiene cuenta, te enviamos un código"
    API->>DB: (en segundo plano) cuenta activa con ese correo → DataRequest PENDING_VERIFICATION + código
    API->>Resend: correo con el código
    P->>API: POST /public/account-deletion/confirm { email, code, acknowledgeBusinessClosure }
    API->>DB: verificar código → programar la eliminación, DataRequest RESOLVED
    API->>Resend: "Programamos la eliminación para el <fecha>. Si cambias de opinión, inicia sesión"
    API-->>P: 200 { deletionScheduledAt }
```

- **Pedir el código** responde de inmediato y siempre igual, y hace el trabajo después de responder, como `password/forgot`: ni el mensaje ni el tiempo delatan si el correo tiene cuenta.
- Solo se envía código si la cuenta existe, no está anonimizada y no tiene ya una eliminación pendiente (en ese caso el correo le recuerda la fecha que ya tiene).
- **El código:** 6 dígitos, vence a los 15 minutos, HMAC con su propio propósito (`account-deletion-code`), 5 intentos por código, 1 minuto entre códigos y 5 al día por cuenta. Mismo `one-time-code.ts` que la recuperación de contraseña. Pedir uno nuevo anula el anterior.
- **Límite por IP + correo:** el mismo `EmailCodeThrottlerGuard` (3 códigos y 10 intentos cada 15 minutos), con contadores propios.
- **Al confirmar:**
  - si la cuenta está activa o desactivada por ella misma: se programa la eliminación y la solicitud queda `RESOLVED`, atendida por el sistema;
  - si es dueña de negocios activos y no marcó la casilla: 400, la página la muestra;
  - si la desactivó un `ADMIN` (`DISABLED`): la solicitud queda `OPEN` para que la atienda una persona, y la página dice que se responderá en 15 días hábiles. Una cuenta bloqueada por soporte no se elimina sola;
  - si es una cuenta `ADMIN`: igual que `DISABLED`, queda `OPEN`.
- Un código equivocado, vencido o agotado responde el mismo 400, igual que en la recuperación de contraseña.

### Crear el primer ADMIN

Script `scripts/grant-admin.js`, con `npm run admin:grant:<entorno> -- --email <correo>` y `--revoke` para quitarlo, como `legal:publish`. Registra `ADMIN_ROLE_GRANTED` o `ADMIN_ROLE_REVOKED` en `AdminAuditLog` con `adminId` vacío y `meta: { by: 'script' }`. Quitar el rol también cierra las sesiones del backoffice de esa cuenta.

## Cambios en código que ya existe

| Dónde | Cambio |
| --- | --- |
| `AuthService.signAccessToken` | Agrega `aud: 'app'` |
| `JwtStrategy` | Rechaza tokens con `aud: 'backoffice'` |
| `AuthService` (refresh, logout, login) | Filtra por `audience = APP`. La rotación se extrae a un método que recibe la audiencia, para que el backoffice la use sin copiarla |
| `main.ts` | `enableCors` con `CORS_ORIGINS` y `credentials: true`; lectura de cookies |
| `AccountLifecycleService` | `requestDeletion` separa la confirmación del trabajo; `deactivateByAdmin` y `reactivateByAdmin` aceptan registrar el `AdminAuditLog` en su transacción |
| `UsersService.update` | Se reusa desde el backoffice; recibe el motivo para el registro |
| `UsersController` | **Se quitan** `GET /users`, `PATCH /users/:id/inactivate` y `PATCH /users/:id/reactivate`, y `PATCH /users/:id` queda solo para el propio usuario. La app no los usa; con el backoffice ya no hacen falta y eran rutas de administración con un token de la app |
| Tarea diaria (`runMaintenance`) | Borra las `DataRequest` en `PENDING_VERIFICATION` de más de 7 días |
| `package.json` | Dependencia nueva `cookie-parser` (y `@types/cookie-parser`) para leer la cookie |

## Variables de entorno nuevas

| Variable | Por defecto | Para qué |
| --- | --- | --- |
| `ADMIN_JWT_EXPIRES_IN` | `15m` | Duración del access token del backoffice |
| `ADMIN_REFRESH_TOKEN_HOURS` | `8` | Duración de la sesión del backoffice, desde el login |
| `ADMIN_COOKIE_SAMESITE` | `strict` | `SameSite` de la cookie (`strict`, `lax` o `none`) |
| `CORS_ORIGINS` | vacía | Orígenes web permitidos, separados por comas. Vacía: CORS abierto como hoy, sin `credentials` |

La cookie es `Secure` en todos los entornos salvo `local`.

## Pruebas

**Unitarias** (`npm test`): mapa de permisos, detección del tipo de búsqueda (correo, celular, documento, id), cálculo de días hábiles y transiciones de estado de `DataRequest`.

**Con base real** (`test/admin.db-spec.ts`, `npm run test:db`):

- Sesión: un `USER` con la contraseña correcta recibe el mismo 401 que una contraseña equivocada, y queda `NOT_ADMIN` en `AuthLog`; un token de la app no sirve en `/api/admin/*` y uno del backoffice no sirve en la app; un refresh del backoffice no sirve en `/api/auth/refresh` y al revés; la rotación y la reutilización funcionan con la cookie; la sesión vence a las 8 h aunque se renueve; login sin `Origin` permitido → 403.
- Permisos: una cuenta que deja de ser `ADMIN` o se desactiva pierde el acceso en la siguiente petición; ningún `ADMIN` puede actuar sobre otro ni sobre sí mismo.
- Búsqueda: encuentra por cada dato escrito de distintas formas; no encuentra por coincidencia parcial; un número que es celular de una y documento de otra devuelve las dos; registra `USER_SEARCHED`.
- Ficha: trae negocios, sesiones y aceptaciones; registra `USER_VIEWED`.
- Acciones: cada una exige motivo, hace el cambio y deja `AdminAuditLog` en la misma transacción; corregir el correo deja `emailVerifiedAt` vacío y envía los dos avisos; un celular repetido → 400; cerrar sesiones borra los `RefreshToken` de la app y no los del backoffice.
- Eliminación: sin solicitud `DELETION` verificada → 400; con ella, queda programada y la solicitud `RESOLVED`.
- `AdminAuditLog`: un `UPDATE` o `DELETE` directo falla; la purga de un negocio y la anonimización no lo tocan.
- Solicitudes: transiciones válidas e inválidas; `dueAt` con fin de semana de por medio; la tarea diaria borra las no verificadas de más de 7 días.
- Página pública: misma respuesta con y sin cuenta; el código correcto programa la eliminación; cuenta `DISABLED` queda `OPEN`; límites de intentos y de códigos.

## Orden de trabajo

1. **Backend**, en `feature/backoffice-admin`:
   1. ✅ Migración: `AdminAuditLog` con su trigger, `DataRequest`, `RefreshToken.audience`, `User.tokensValidAfter` y los eventos nuevos de `AuthLog`.
   2. ✅ `aud` en los tokens de la app y filtro por `audience` en `auth`.
   3. ✅ Sesión del backoffice, guard de permisos, `CORS_ORIGINS`.
   4. ✅ Búsqueda, ficha y eventos.
   5. ✅ Acciones sobre personas.
   6. ✅ Solicitudes de datos y endpoints públicos.
   7. ✅ Script `admin:grant`, quitar las rutas viejas de `users`, documentación (`docs/backoffice/`, `arquitectura.md`, `auth.md`, `auth-log.md`, `users.md`, `account-lifecycle.md`, `entornos-y-configuracion.md`, `pruebas.md`) y pruebas (`test/admin.db-spec.ts`, 68).
2. **Frontend**, en el repo nuevo `appuntao-backoffice`: login y sesión, buscar persona, ficha, solicitudes, página pública. Con su README.
3. Probar juntos en local, después desplegar en QA.

## Decisiones (2026-11-28)

1. **La página pública programa la eliminación sola**, con el código correcto y los mismos 15 días para arrepentirse que en la app. Solo las cuentas `DISABLED` o `ADMIN` quedan `OPEN` para una persona. **Por qué:** Google Play exige la página aunque la app ya permita eliminar la cuenta; así nadie del equipo tiene que revisarla a diario para cumplir el plazo.
2. **El motivo se exige solo en las acciones que cambian algo.** Abrir una ficha, buscar o ver eventos queda registrado en `AdminAuditLog`, sin motivo.
3. **`User.tokensValidAfter`:** al cerrar sesiones desde el backoffice, los access tokens emitidos antes dejan de servir de inmediato, en la app y en el backoffice (`AuthService.userForAccessToken`). Por ahora solo lo usa el backoffice; el cambio de contraseña sigue igual que antes, para no sacar a la persona de la app en el mismo momento.
4. **`cookie-parser`** se agregó como dependencia.
5. **Dominio del backoffice:** se define al llegar al frontend. La recomendación sigue siendo el proxy (`/api/*` → Render).

## Pendientes

- **Retención de `AdminAuditLog` y `DataRequest`.** No se borran por ahora. La Política de Tratamiento de Datos debe decir cuánto se guardan; es pregunta para el abogado, junto con los 12 meses de `AuthLog`.
- **Responder una consulta (`ACCESS`).** En esta etapa el `ADMIN` responde con lo que ve en la ficha. Un botón que descargue los datos de la persona podría ir en esta etapa o en la 4.
- **2FA (TOTP)** para las cuentas `ADMIN`, antes de production.
