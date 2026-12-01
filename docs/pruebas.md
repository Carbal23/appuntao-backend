# Pruebas

Cómo se prueban el backend y qué falta. Sigue la convención de NestJS: Jest para todo, pruebas unitarias junto al código y pruebas de punta a punta (e2e) en `test/`. Las que necesitan Postgres de verdad corren contra una base de pruebas propia, `appuntao_test`.

## Los tres tipos de prueba

| | Unitarias | De punta a punta (e2e) | Con base real |
| --- | --- | --- | --- |
| Dónde | Junto al archivo que prueban: `src/<modulo>/<archivo>.spec.ts` | `test/<tema>.e2e-spec.ts` | `test/<modulo>.db-spec.ts` |
| Qué prueban | Una pieza sola: un service, un guard, una regla | Una petición HTTP con módulos sueltos | Peticiones HTTP a la aplicación completa (`AppModule`): guards, DTOs, transacciones, SQL |
| Base de datos | Nunca. `PrismaService` se reemplaza por un objeto de mentira (mock) | Mock | `appuntao_test` en el Postgres local, vaciada antes de cada prueba |
| Comando | `npm test` | `npm run test:e2e` | `npm run test:db` |
| Configuración | `jest` en `package.json` (`rootDir: src`) | `test/jest-e2e.json` | `test/jest-db.json` y `test/db/` |

**Cuándo usar cada una.** La unitaria es rápida y sirve para las reglas y para el orden de las consultas. La de base real hace falta cuando la regla depende de Postgres: los `FOR UPDATE`, los decimales (`Decimal(12, 2)`), los índices únicos, las consultas con `$queryRaw` y las peticiones simultáneas. Un mock no prueba nada de eso.

Las tres configuraciones traducen los imports `src/...` (`moduleNameMapper`), igual que `tsconfig.json`. Sin eso Jest no encontraba ningún módulo: esa era la razón de que `npm test` estuviera roto.

**Por qué junto al código.** Es lo que genera `nest g` y lo que espera la configuración de Jest. Al abrir un archivo se ve en seguida si tiene pruebas, y al moverlo o borrarlo se mueven sus pruebas. `tsconfig.build.json` excluye `**/*spec.ts` y `test/`: las pruebas no llegan a `dist/`.

## Comandos

| Comando | Qué hace |
| --- | --- |
| `npm test` | Corre todas las unitarias |
| `npm test -- payments` | Solo los archivos cuyo nombre contiene `payments` |
| `npm run test:watch` | Vuelve a correr las pruebas al guardar |
| `npm run test:cov` | Unitarias con cobertura, en `coverage/` (no va en Git). No cuenta DTOs, módulos, `main.ts` ni `maintenance.ts` |
| `npm run test:e2e` | Corre las e2e |
| `npm run test:db` | Corre las pruebas con base real (una a la vez, `--runInBand`). La primera vez crea `appuntao_test` |
| `npm run test:db -- -t "pago global"` | Solo las pruebas cuyo nombre contiene ese texto |

Antes de abrir un pull request: `npm test`, `npm run test:e2e`, `npm run test:db`, `npm run lint` y `npm run build`. GitHub corre lo mismo solo, con cada push (ver [En GitHub](#en-github-github-actions)).

## En GitHub (GitHub Actions)

`.github/workflows/pruebas.yml` corre en cada push a cualquier rama y en cada pull request:

1. `npm ci` y `npx prisma generate`;
2. lint sin `--fix` (si algo está mal formateado, falla en lugar de corregirlo);
3. `npm run build`;
4. `npm test`, `npm run test:e2e` y `npm run test:db`.

**La base.** Para `test:db`, GitHub levanta un Postgres 17 temporal (`services: postgres`) y lo borra al terminar. `TEST_DATABASE_URL` apunta a él y `JWT_SECRET` es uno de prueba escrito en el archivo. No hay secretos que configurar, y las pruebas nunca tocan development ni production.

**Cuánto cuesta.** El repositorio es público: los minutos de Actions son gratis y sin límite. En uno privado, la cuenta gratis trae 2.000 minutos al mes, y cada corrida tarda unos 3 minutos.

**Dónde se ve.** En la pestaña **Actions** del repositorio, y como ✓ o ✗ junto a cada commit y en cada pull request. Si la corrida falla, GitHub le avisa por correo a quien hizo el push. Si se hace push de nuevo a la misma rama, se cancela la corrida anterior.

**Para que no se despliegue algo roto**, Render despliega solo si la corrida pasó: en el servicio, **Settings → Build & Deploy → Auto-Deploy → After CI Checks Pass**. Ver [despliegue](despliegue.md#configuración-del-servicio).


## Cómo se escribe una prueba unitaria

Un service se arma con `Test.createTestingModule` y cada dependencia se reemplaza con `useValue`. Así se prueba la lógica sin base de datos y cada prueba arranca de cero (`clearMocks` está activo).

```ts
const moduleRef = await Test.createTestingModule({
  providers: [
    BusinessOwnershipService,
    { provide: PrismaService, useValue: prisma },   // mock
    { provide: AuditService, useValue: { log: jest.fn() } },
  ],
}).compile();
const service = moduleRef.get(BusinessOwnershipService);
```

Para las transacciones, el mock de `$transaction` llama a la función con un `tx` de mentira:

```ts
const prisma = {
  $transaction: jest.fn((fn) => fn(tx)),
};
```

Las funciones sueltas (reglas como `canManageRole`) se prueban directamente, sin módulo.

### Convenciones

- **Un `describe` por clase o función, y uno por método.** Los nombres de las pruebas van en español y dicen la regla de negocio: `'respeta el tope de negocios activos de quien acepta'`, no `'should throw'`.
- **Se prueba lo que pide la regla, no la implementación.** Por ejemplo, que no se cambie el dueño cuando se llega al tope, no cuántas veces se llamó a cada método de Prisma. La excepción son las garantías que dependen del orden o de la cantidad de consultas: el bloqueo antes del conteo, la purga por lotes o una sola consulta en los guards.
- **Cada error de negocio tiene su prueba:** 400, 403, 404 y 409, con el mensaje cuando la app lo muestra.
- **Lo que se espera en el log no se imprime.** Si la prueba provoca un `Logger.error` a propósito, se silencia con `jest.spyOn(Logger.prototype, 'error').mockImplementation()`.
- **Los mocks guardan referencias propias** (`queryRaw`, `count`) en lugar de leer `prisma.$queryRaw`: así ESLint no marca `unbound-method`.
- **Un error que se corrige trae su prueba**, que falla sin el arreglo.

## Pruebas con base real

### La base de pruebas

- **Cuál es.** `appuntao_test`, en el mismo Postgres de `.env.local`: se toman el usuario, la clave, el host y el puerto, y solo cambia el nombre de la base. No hay que crear archivos ni variables nuevas.
- **Cómo se prepara.** Antes de correr, `test/db/global-setup.ts` crea la base si no existe y le aplica las migraciones pendientes (`prisma migrate deploy`), las mismas de development y production. Una migración nueva se aplica sola la próxima vez.
- **Cómo se limpia.** Cada prueba vacía todas las tablas (`TRUNCATE … CASCADE`, menos `_prisma_migrations`) y arma sus propios datos. Ninguna depende de otra ni del orden.
- **Otra base.** Con `TEST_DATABASE_URL` se usa otra, por ejemplo en CI.

**Nunca borra una base de verdad.** `test/db/test-env.ts` se niega a correr si:

- el nombre de la base no termina en `_test`;
- sin `TEST_DATABASE_URL`, `.env.local` apunta a un servidor que no es local.

Una `DATABASE_URL` puesta en la terminal se ignora siempre: se usa la de `.env.local`.

Las pruebas fijan `NODE_ENV=test`, apagan la verificación del correo y no mandan correos.

### Cómo se escribe

```ts
let t: TestApp;
beforeAll(async () => { t = await createTestApp(); });   // AppModule + configureApp
afterAll(() => t.close());

it('baja el saldo y deja la deuda en PARTIAL', async () => {
  await resetDatabase(t.prisma);
  const owner = await createUser(t.prisma);
  const business = await createBusiness(t.prisma, owner.id);   // con el dueño como OWNER
  const debtor = await createDebtor(t.prisma, business.id);
  const debt = await createDebt(t.prisma, { businessId: business.id, debtorId: debtor.id, createdBy: owner.id, amount: 100 });

  const api = asMember(t.app, await t.tokenFor(owner), business.id);   // Bearer + x-business-id
  await api.post('/api/payments', { debtId: debt.id, amount: 30, method: 'CASH' }).expect(201);

  expect(await debtState(t.prisma, debt.id)).toEqual({ balance: '70.00', status: 'PARTIAL' });
});
```

| Archivo | Qué tiene |
| --- | --- |
| `test/db/test-app.ts` | `createTestApp()` (la aplicación completa, con un token como el del login), `resetDatabase()`, `asMember()` (`get`, `post`, `patch`, `delete`), `resetLimits()` (borra los conteos de `@Throttle`, que viven en memoria) y `emails` (los correos que se habrían enviado: `EmailProvider` se reemplaza y nada sale a Resend) |
| `test/db/factories.ts` | `createUser` (con `password`, para iniciar sesión, y cualquier otro campo), `createBusiness`, `addMember`, `createDebtor` (con celular, documento, cuenta vinculada…), `createDebtorInvitation`, `createLegalDocument` (`resetDatabase` borra los tipos de documento que siembra la migración), `createDebt` y `debtState` (saldo como texto, `"70.00"`) |
| `test/db/test-env.ts` | Las variables y las barreras de arriba |
| `test/db/global-setup.ts` | Crea la base y aplica las migraciones |
| `test/db/schedule.stub.ts` | Reemplaza `@nestjs/schedule`. Desde la versión 12 el paquete es solo ESM y Jest no lo carga con Node 22. La aplicación sí lo carga, y en las pruebas la tarea diaria no debe correr |

`src/app.setup.ts` (`configureApp`) tiene el prefijo `/api` y el `ValidationPipe`. Lo usan `main.ts` y las pruebas, así que una prueba no pasa con una configuración distinta a la real.

### Peticiones simultáneas y bloqueos

Hay dos formas de probarlas, y hacen falta las dos:

- **Carreras.** Se mandan varias peticiones a la vez (`Promise.all`) y se revisa el resultado: cuántas entraron y que el saldo cuadre. Ojo: también pasan sin bloqueo cuando las peticiones son tan rápidas que no llegan a cruzarse. Se comprobó quitando el `FOR UPDATE`.
- **Bloqueo forzado.** Otra transacción bloquea la deuda y la cambia sin confirmar. La petición tiene que esperar y ver el cambio; sin `FOR UPDATE` leería el saldo viejo. Estas no dependen de la suerte: al quitar cualquiera de los bloqueos del service, falla su prueba.

## Qué está probado hoy

| Archivo | Qué cubre |
| --- | --- |
| `src/providers/email.provider.spec.ts` | Los nombres que escriben los usuarios se escapan en el HTML de los correos |
| `src/business-user/team-rules.spec.ts` | Quién maneja a quién en el equipo |
| `src/business/business-cap.spec.ts` | Tope de 10 negocios activos: bloqueo del usuario y conteo |
| `src/business/business-ownership.service.spec.ts` | Aceptar una transferencia: cambio de dueño y tope |
| `src/auth/guards/business-guards.spec.ts` | `BusinessContextGuard` y `BusinessRoleGuard`: errores y una sola consulta por petición |
| `src/health/health.controller.spec.ts` | `/health` no consulta la base; `/health/ready` sí, con tiempo límite |
| `src/account-lifecycle/account-lifecycle.service.spec.ts` | La purga de un negocio cerrado: lotes, orden de borrado y lo que se conserva |
| `src/auth/one-time-code.spec.ts` | Códigos de 6 dígitos: HMAC, comparación y claves separadas por propósito |
| `src/auth/auth.service.spec.ts` | Login y refresh con el correo sin verificar: 403 `EMAIL_NOT_VERIFIED`, código enviado, sin tokens |
| `src/config/account.config.spec.ts` | La verificación del correo se exige siempre en production y es opcional en local y QA |
| `src/email-verification/email-verification.service.spec.ts` | Pedir y verificar el código: límites, intentos, mismo error para todo, correo cambiado |
| `src/invitations/invitations.service.spec.ts` | Aceptar desde `incoming` exige el código de la invitación |
| `src/common/validation/contact.validators.spec.ts` | Normalización y validación de correo, celular, documento (con su tipo), nombre y contraseña, tal como las aplica el `ValidationPipe` |
| `src/common/validation/user-identifier.spec.ts` | El mismo celular escrito de cualquier forma cuenta igual en el límite de login; con qué condiciones se busca la cuenta |
| `src/legal/legal-content.spec.ts` | Texto de un documento legal: la misma huella con saltos de Windows o de Linux, el título y los avisos de formato y de datos por completar, con su línea |
| `src/admin/data-requests/data-request.rules.spec.ts` | Plazos de las solicitudes de datos en días hábiles (sin sábados ni domingos, contando el día en Bogotá) y en qué estados se puede actuar |
| `src/auth-log/auth-log.service.spec.ts` | Qué se guarda de lo que se escribió al entrar (nunca algo que parezca una contraseña sin cuenta) y que un fallo al guardar no tumbe la petición |
| `src/audit/audit.service.spec.ts` | Con transacción un fallo la revierte; sin ella solo queda en el log |
| `src/debtors/debtors.service.spec.ts` | Duplicados: solo fichas activas, solo los datos que vienen y el campo que choca; saldo sumado en `Decimal`; bloquear antes de quitar; búsqueda por dígitos y `hasDebt` |
| `src/debts/debts.service.spec.ts` | Margen de un día en el vencimiento; moneda del negocio; negocio abierto y cliente activo dentro de la transacción; `overdue` y `status` con AND; bloquear antes de anular |
| `src/payments/payments.service.spec.ts` | Recálculo del saldo y del estado; bloquear antes de leer; los reversos revisan primero que el negocio siga abierto; reparto del pago global; reverso: grupo, segunda mirada después del bloqueo, ids bloqueados en orden |
| `test/health.e2e-spec.ts` | Las dos rutas de health por HTTP, con el prefijo `/api` |
| `test/legal.db-spec.ts` | Legal contra la base: versión vigente (la más reciente ya publicada, sin las futuras ni los tipos desactivados), filtro por público, qué le falta a cada persona (los de negocios solo con un negocio activo), aceptar (versión vieja, inventada, repetida) y que una versión nueva vuelve a quedar pendiente y el login la avisa (8 pruebas) |
| `test/account-lifecycle.db-spec.ts` | El ciclo de la cuenta contra la base: desactivar (cierra sesiones, el negocio sigue), límite de confirmaciones compartido entre las cuatro rutas, vista previa y eliminación (confirmar el cierre de negocios), desactivar y reactivar como ADMIN (desde el backoffice), transferir el negocio (proponer, aceptar con los documentos, rechazar, cancelar, vencer, historial, tope de 10, miembro que ya no está), y la tarea diaria llamada con la fecha que se quiera: anonimizar, cerrar los negocios de la dueña, 48 meses inactiva, purgar un negocio cerrado con todo lo suyo, vencer invitaciones y transferencias y borrar registros viejos (26 pruebas) |
| `test/admin.db-spec.ts` | Backoffice contra la base: sesión (solo ADMIN, mismo 401 para todo, cookie httpOnly que rota y vence a las 8 h, `Origin`, límite de intentos), los tokens y refresh tokens de la app y del backoffice no se cruzan, `tokensValidAfter`; buscar por cada dato y sin coincidencias parciales, ficha y estados, eventos, historial y que sin registro no hay datos; acciones con motivo (corregir contacto con avisos, cerrar sesiones, desactivar, reactivar, programar la eliminación con solicitud), nada sobre cuentas ADMIN, la acción se revierte si falla el registro; `AdminAuditLog` rechaza `UPDATE` y `DELETE`; solicitudes de datos (registrar, plazos, listar, tomar, resolver, rechazar) y la página pública de eliminación (misma respuesta con o sin cuenta, código, intentos, casilla de negocios, cuenta desactivada por soporte, eliminación ya programada, limpieza diaria) (68 pruebas) |
| `test/admin-legal.db-spec.ts` | Backoffice, documentos legales: catálogo con vigente, programadas y aceptación (sin cuentas anonimizadas ni desactivadas, solo dueños para los de negocios), versiones y texto, revisar sin guardar, publicar de una vez o programada (queda pendiente para quien aceptó la anterior y en el historial), avisos que hay que confirmar, versión repetida y texto idéntico, cada error en español, y cancelar solo una programada (13 pruebas) |
| `test/users.db-spec.ts` | Users contra la base: registro (normalización, documentos obligatorios, correo, celular o documento repetidos, cuenta desactivada, datos de una anonimizada libres, dos registros a la vez, validación, límite de 10 por hora), ver (solo el propio usuario), que ya no hay rutas de ADMIN en `/api/users`, qué edita el usuario (solo sus nombres), cambiar la contraseña (cierra sesiones, límite de 5) y el dashboard (31 pruebas). La pareja tipo-número del documento al corregirlo se prueba ahora en el backoffice |
| `test/auth.db-spec.ts` | Auth contra la base: login con correo, celular o cédula en cualquier formato, mismo error con o sin cuenta, dato de dos cuentas, cuenta desactivada, con eliminación pendiente o bloqueada por un administrador, límite de 5 por minuto escrito como se escriba, token de una cuenta desactivada, refresh con rotación, reutilización y tres a la vez, logout de una o de todas, y recuperar la contraseña: código de un solo uso, dos cambios a la vez, 5 intentos y código anterior anulado (37 pruebas) |
| `test/invitations.db-spec.ts` | Invitations contra la base: invitar clientes (a su celular, con WhatsApp) y empleados (con el correo y su código), quién invita a quién, duplicados y vencidas, listar según el rol, reenviar y cancelar, `incoming` y vista por código sin datos de más, aceptar por código y desde la lista (exige el código), otra cuenta no acepta, dos veces, vencida, negocio cerrado, ya cliente desde otra ficha, rechazar, tres aceptaciones a la vez y el límite de 10 por minuto (32 pruebas) |
| `test/business.db-spec.ts` | Business contra la base: crear con los documentos para negocios (versión vieja, ya aceptados, ninguno publicado), validación, tope de 10 con un bloqueo forzado, listar y ver, cerrados con fecha de borrado, editar con auditoría, cerrar con deudas, lo pendiente que se cancela, reabrir (plazo y tope), descargar el Excel, y cerrar y reversar a la vez con bloqueos forzados (34 pruebas) |
| `test/business-user.db-spec.ts` | El equipo contra la base: listar (solo el negocio, búsqueda, páginas estables con la misma fecha, orden por rol), cambiar el rol y sacar con las reglas de quién maneja a quién, salir del negocio, transferencias pendientes que se cancelan, pérdida de permisos en la siguiente petición, y dos bloqueos forzados con una transferencia en curso (29 pruebas) |
| `test/debtors.db-spec.ts` | Debtors contra la base: crear (normalización, duplicados, fichas quitadas, validación, roles, negocio cerrado), listar y buscar (saldo exacto, `hasDebt`, celular con `+57`, cédula con puntos, orden y páginas), resumen y ranking, detalle con todas las deudas, editar (duplicados, pareja tipo y número), quitar (saldo, cuenta, invitaciones), desvincular por los dos lados, modo cliente, `me/all`, y fiar y quitar a la vez con bloqueos forzados (59 pruebas) |
| `test/debts.db-spec.ts` | Debts contra la base: fiar (montos, vencimiento, cliente quitado, negocio cerrado, roles), listar y filtrar (vencidas, estado, búsqueda, orden, páginas sin repetir), anular (abonos o descuentos vigentes, reversados, estados no permitidos), anular y abonar a la vez, y bloqueos forzados (45 pruebas) |
| `test/payments.db-spec.ts` | Payments completo contra la base: abono, descuento, pago global y reversos, con roles, validación, negocio ajeno (404), centavos, auditoría, peticiones simultáneas y bloqueos forzados (47 pruebas) |

## Plan por módulos

Se avanza un módulo a la vez, en este orden: primero lo que mueve plata, después permisos y acceso. Cada módulo lleva sus unitarias (`src/<modulo>/*.spec.ts`) y, si depende de Postgres, su `test/<modulo>.db-spec.ts`, en una rama `test/<modulo>`.

| Orden | Módulo | Qué probar primero |
| --- | --- | --- |
| 1 | `payments` | **Hecho (2026-11-26).** Abono, descuento y pago global (reparto de la más antigua a la más nueva); no pasar del saldo; reversos (uno por movimiento, el grupo completo); recálculo del saldo y del estado |
| 2 | `debts` | **Hecho (2026-11-27).** Fiar (monto, vencimiento, deudor inactivo, negocio cerrado); anular solo una deuda `OPEN` sin abonos vigentes; filtros `overdue` y `status` |
| 3 | `debtors` | **Hecho (2026-11-28).** Duplicados por teléfono o documento; quitar solo sin saldo; vincular y desvincular; saldo total y ranking |
| 4 | `business-user` | **Hecho (2026-11-28).** Cambiar rol, sacar y salirse, con `team-rules` |
| 5 | `business` | **Hecho (2026-11-28).** Crear con documentos legales, editar, cerrar con deudas, reabrir hasta la fecha de borrado |
| 6 | `invitations` | **Hecho (2026-11-28).** Quién puede invitar, destinatario correcto, aceptar dos veces, vencidas |
| 7 | `auth` | **Hecho (2026-11-28).** Login (tiempo constante, cuenta inactiva, reactivar), rotación y reutilización del refresh token, recuperar la contraseña |
| 8 | `users` | **Hecho (2026-11-28).** Registro, edición (campos solo de ADMIN), cambiar la contraseña |
| 9 | `account-lifecycle` | **Hecho (2026-11-28).** Desactivar, eliminar, anonimizar, tarea diaria |
| 10 | `legal`, `audit`, `auth-log`, `common/validation` | **Hecho (2026-11-28).** Versiones vigentes y aceptación; normalización de correo, teléfono y documento |

## Pendientes

- El plan por módulos quedó completo el 2026-11-28. Cada módulo nuevo lleva sus pruebas en la misma rama que lo crea: el backoffice tiene `test/admin.db-spec.ts` y `test/admin-legal.db-spec.ts`.
- `health`, `email-verification` y `prisma` no tienen `db-spec`: `health` no toca datos y tiene su e2e; `email-verification` se cubre con su unitaria, porque en las pruebas la verificación está apagada; `prisma` es la conexión.
