# Módulo `users`

**Código:** `src/users/`

## Propósito

Registro y gestión de las cuentas de usuario: crear la cuenta con su aceptación legal, consultar y editar los datos, cambiar la contraseña y armar el dashboard con los negocios del usuario.

## Alcance

**Hace:**
- Registro público con validación y normalización de datos, y registro de las aceptaciones legales en la misma transacción.
- Consulta y edición del propio usuario (solo sus nombres). El equipo de soporte ve y corrige a las personas desde el [backoffice](../backoffice/etapa-1.md), no desde aquí.
- Cambio de contraseña, que cierra todas las sesiones.
- Dashboard: negocios propios, negocios donde trabaja y negocios donde es cliente.
- Expone las rutas de ciclo de vida de la propia cuenta (`/users/me/deactivate`, `/users/me/deletion`). La lógica está en `account-lifecycle` ([account-lifecycle.md](account-lifecycle.md)).
- `updateContact`: la corrección de correo, celular y documento que usa el backoffice, con las mismas reglas que el registro.

**No hace:**
- Login ni sesiones: [`auth`](auth.md).
- Publicar o aceptar documentos legales después del registro: [`legal`](legal.md).
- Recuperar la contraseña olvidada: está en [`auth`](auth.md#recuperar-la-contraseña).
- Buscar a otras personas por su correo, teléfono o documento: se quitó (ver [Decisiones](#decisiones-y-pendientes)). Para sumar a alguien a un negocio se usa [`invitations`](invitations.md).

## Modelos

| Modelo | Uso en este módulo |
| --- | --- |
| `User` | La cuenta |
| `UserConsent` | Aceptaciones legales del registro (a través de `LegalService`) |
| `RefreshToken` | Se borran todos al cambiar la contraseña |
| `Business`, `BusinessUser`, `Debtor` | Lectura, para el dashboard |
| `AuthLog` | Eventos de cambio de contraseña |

## Datos del usuario

| Campo | Regla | Se guarda como |
| --- | --- | --- |
| `firstName`, `lastName` | Obligatorios, hasta 60 caracteres. Letras, espacios, apóstrofo, punto y guion | Sin espacios al inicio ni al final |
| `documentType` | `CC`, `NIT` o `FOREIGNER` | — |
| `documentNumber` | Obligatorio y único. CC: 6 a 10 dígitos. NIT: 9, o 10 con el dígito de verificación. Extranjería: 3 a 20 letras o números | CC y NIT solo dígitos (`1.032.876.361` → `1032876361`); extranjería en mayúsculas sin separadores |
| `email` | **Obligatorio** y único | En minúsculas |
| `phone` | **Obligatorio** y único. Celular (`3XXXXXXXXX`) o fijo (`60XXXXXXXX`) de Colombia | 10 dígitos, sin `+57` ni espacios |
| `password` | Mínimo 8 caracteres y máximo 72 bytes, con al menos una letra y un número | Hash bcrypt |
| `role` | El registro siempre crea `USER`. Se cambia solo con el script `admin:grant` (ver [backoffice](../backoffice/etapa-1.md#crear-el-primer-admin)) | `USER` o `ADMIN` |

La normalización hace que el mismo correo o teléfono no quede registrado dos veces con distinta escritura, y que el login los encuentre se escriban como se escriban.

Correo y teléfono son obligatorios porque son los datos con los que la persona inicia sesión, la encuentran para agregarla a un negocio y le llegan las invitaciones. En la base siguen siendo columnas opcionales, porque la anonimización de una cuenta los borra. Si falta uno, la API responde un solo mensaje por campo (`"El correo electrónico es obligatorio"`, `"El teléfono es obligatorio"`).

La regla de contraseña aplica al registro y al cambio de contraseña, **no al login**, para que las cuentas creadas con la regla anterior sigan entrando.

Las respuestas nunca incluyen la contraseña ni los campos de estado interno: se usa `userSafeSelect` (`id`, nombres, correo, teléfono, rol, documento, fechas).

## Endpoints

| Método | Ruta | Acceso | Qué hace |
| --- | --- | --- | --- |
| `POST` | `/api/users` | Público. 10 por hora por IP | Registrar un usuario |
| `GET` | `/api/users/:id` | El propio usuario | Ver el propio usuario |
| `PATCH` | `/api/users/:id` | El propio usuario (solo nombres) | Editar el propio usuario |
| `PATCH` | `/api/users/me/password` | Autenticado | Cambiar la contraseña |
| `GET` | `/api/users/me/dashboard` | Autenticado | Negocios del usuario |
| `POST` | `/api/users/me/deactivate` | Autenticado | Desactivar la propia cuenta → `account-lifecycle` |
| `GET` | `/api/users/me/deletion-preview` | Autenticado | Qué pasará si elimina la cuenta → `account-lifecycle` |
| `POST` | `/api/users/me/deletion` | Autenticado | Solicitar la eliminación → `account-lifecycle` |

**Se quitaron el 2026-11-28** `GET /api/users` (listar), `PATCH /api/users/:id/inactivate` y `/reactivate`, y la parte de `ADMIN` de `GET` y `PATCH /api/users/:id`. La app no las usaba. Ahora todo eso se hace desde el [backoffice](../backoffice/etapa-1.md) (`/api/admin/users`), con su propio login, motivo obligatorio y registro de cada consulta y cambio. Un token de la app, aunque sea de una cuenta `ADMIN`, ya no ve ni edita a otras personas.

## Flujos

### Registro

1. El frontend obtiene los documentos legales vigentes con `GET /api/legal/current` y los muestra.
2. Envía `POST /api/users` con los datos y `acceptedLegalDocumentIds`: los ids de **todos** los documentos vigentes. Si falta alguno, se rechaza. Si no hay documentos vigentes publicados, responde 503.
3. Se comprueba que no exista otro usuario con el mismo correo, teléfono o documento:
   - si existe y está **desactivado**, el mensaje indica que inicie sesión para reactivarla o contacte a soporte;
   - si existe y está activo, se indica qué dato está repetido.
4. En una transacción se crea el usuario (rol `USER`) y sus aceptaciones (`UserConsent`, con IP y user agent).
5. Si el entorno exige verificar el correo (siempre en production), se envía un código al correo y la respuesta trae `emailVerificationRequired: true`: la app pide el código antes del login. Ver [email-verification](email-verification.md).
6. El registro no inicia sesión: el frontend hace login a continuación.

### Edición

- Solo el propio usuario, y solo `firstName` y `lastName`. Si envía correo, teléfono o documento responde 403 ("Estos datos los corrige soporte"); `role` ya no está en el DTO y responde 400. Ningún campo se puede vaciar: `null` responde 400.
- **Corrección por soporte** (`updateContact`, desde `PATCH /api/admin/users/:id/contact`): correo, celular, tipo y número de documento, con motivo. Ninguno se puede vaciar. Si cambia el correo, queda sin verificar (`emailVerifiedAt: null`) y se avisa al correo anterior y al nuevo. El documento se valida como queda guardado: si llega solo el número, con el tipo que ya tenía; si llega solo el tipo, con el número que ya tenía. Pasar a `NIT` una cédula de 7 dígitos responde 400. El cambio y su registro en `AdminAuditLog` van en la misma transacción.
- **Por qué el usuario no cambia su correo ni su teléfono:** deciden qué invitaciones ve y a dónde llega el código para recuperar la contraseña. Cambiarlos sin verificar el dato nuevo le daría la cuenta a quien tenga la sesión abierta. Cuando se permita, el correo nuevo se confirmará con la contraseña y con un código.
- La contraseña no se cambia por aquí (va por `/me/password`), y las aceptaciones legales tampoco (van por `/legal/accept`).

### Cambio de contraseña

1. Exige la contraseña actual. Si no coincide, registra `PASSWORD_CHANGE_FAILED` y responde 400.
2. En una transacción guarda la nueva y **borra todos los refresh tokens** del usuario: se cierran las sesiones de todos los dispositivos, incluido el actual.
3. Registra `PASSWORD_CHANGED`.

El access token en uso sigue funcionando hasta que venza. Después, el usuario debe volver a iniciar sesión.

### Dashboard

| Lista | Qué incluye |
| --- | --- |
| `ownedBusinesses` | Negocios de los que es dueño, **incluidos los inactivos** (traen `inactivatedAt`), porque el dueño todavía puede descargar su información |
| `workingBusinesses` | Negocios **activos** donde es miembro y no es el dueño, con su rol. El dueño también es miembro `OWNER` de su negocio; se excluye para no repetirlo |
| `clientBusinesses` | Registros de deudor vinculados a su cuenta, de negocios activos |

## Permisos y seguridad

- **Las confirmaciones con contraseña tienen límite:** 5 intentos cada 15 minutos por usuario, sumando cambiar la contraseña, desactivar la cuenta, eliminarla y transferir un negocio (`PasswordConfirmThrottlerGuard`, en `src/common/guards/`). Pasado el límite responden 429, aunque la contraseña sea la correcta. Cuenta cada intento, acierte o no. Sin el límite, alguien con la sesión abierta podría probar contraseñas hasta acertar.
- El registro tiene límite por IP (10 por hora) para evitar la creación masiva de cuentas y usar el registro para averiguar qué datos están registrados.
- Detrás de un proxy hace falta `TRUST_PROXY=1` para que los límites usen la IP real (ver [auth.md](auth.md#permisos-y-seguridad)).

## Integraciones

| Con | Para qué |
| --- | --- |
| `legal` | Validar que se aceptan todos los documentos vigentes y registrar las aceptaciones |
| `auth-log` | Registrar cambios de contraseña |
| `account-lifecycle` | Desactivación, eliminación y reactivación de cuentas |
| `auth` | Usa `userSafeSelect` y `serializeUser` de este módulo |

## Errores

| Código | Cuándo |
| --- | --- |
| 400 | Datos inválidos; correo, teléfono o documento ya registrados; contraseña actual incorrecta |
| 403 | Ver o editar a otro usuario; editar correo, teléfono o documento (los corrige soporte) |
| 404 | Usuario no encontrado |
| 429 | Límite de registro superado |
| 503 | Registro sin documentos legales vigentes publicados |

## Pruebas automáticas (2026-11-28)

`test/users.db-spec.ts` (`npm run test:db`) son las pruebas contra `appuntao_test` (ver [pruebas](../pruebas.md)). La corrección de datos por soporte se prueba en `test/admin.db-spec.ts`. Encontraron una falla, ya corregida:

| Falla | Corrección |
| --- | --- |
| Un `ADMIN` podía guardar un documento que no cumple la regla de su tipo: `AB12` en una cédula, o pasar a `NIT` una cédula de 7 dígitos. Si llegaba solo el número, el DTO no conocía el tipo y no lo validaba | Se valida la pareja tipo-número como queda guardada, igual que en [debtors](debtors.md). Hoy esa corrección la hace soporte desde el backoffice |

## Decisiones y pendientes

- **Decisión:** el usuario no puede cambiar su correo, teléfono ni documento. **Por qué (por confirmar):** son los datos con los que se le identifica, se le busca y se le invita; cambiarlos sin verificarlos permitiría quedarse con invitaciones dirigidas a otra persona.
- **Decisión:** el registro no acepta `role` y siempre crea `USER`. **Por qué:** el DTO anterior aceptaba `role` aunque el servicio lo ignoraba; ahora el contrato de la API refleja lo que de verdad pasa.
- **Decisión:** correo y teléfono obligatorios en el registro. **Por qué:** sin ellos la cuenta no podía recibir ni aceptar invitaciones, y la validación de duplicados fallaba (ver el siguiente punto).
- **Corregido:** la búsqueda del usuario existente en el registro armaba `OR: [{ email: data.email ?? undefined }, ...]`. Prisma interpreta `{ email: undefined }` como `{}`, que coincide con **cualquier** usuario, así que un registro sin correo podía fallar con un falso "ya existe una cuenta... pero está desactivada". Ahora el `OR` solo incluye los datos que llegan.
- **Revisado (2026-11-22):** en development las 7 cuentas activas tienen correo y teléfono, y todos los teléfonos están normalizados. No hace falta pedirles que los completen. Hay que repetir la consulta en production antes de desplegar ahí.
- **Decisión (2026-11-22):** se eliminó `GET /users/lookup`. **Por qué:** servía para agregar miembros a mano, que ahora se hace por invitación, y la app ya no lo usaba. Dejaba que cualquier usuario con sesión escribiera un celular o un documento y supiera a nombre de quién está: una filtración de datos personales sin uso.
- **Pendiente:** recuperación de contraseña.
- **Pendiente:** verificación de correo y teléfono.
