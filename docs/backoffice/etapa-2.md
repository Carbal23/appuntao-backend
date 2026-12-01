# Backoffice, etapa 2: documentos legales

**Estado:** backend y frontend completos (2026-12-01) en `feature/backoffice-admin`; falta probarlo junto con la etapa 1. No está en development.
**Código:** `src/admin/legal/` y `src/legal/legal-content.ts` (backend); `src/pages/legal/` en `appuntao-backoffice` (frontend).
**Rama:** `feature/backoffice-admin`.

Las decisiones generales están en el [README del backoffice](README.md) y la sesión, los permisos y el historial, en la [etapa 1](etapa-1.md). Las reglas de qué versión rige y qué se le exige a cada persona no cambian: siguen en el [módulo `legal`](../modulos/legal.md).

## Objetivo

Publicar términos, política de datos y acuerdos desde una pantalla, con las mismas garantías que el script `legal:publish` y algunas más, sin que nadie tenga que correr comandos contra la base de production.

**Hace:**
- Ver el catálogo: cada tipo con su versión vigente, las programadas y cuántas de las personas a quienes se les exige ya aceptaron la vigente.
- Ver todas las versiones de un tipo y leer cualquiera, como la muestra la app, o en Markdown, y descargarla como `.md`.
- Publicar una versión nueva, de una vez o programada, después de revisarla: formato que entiende la app, datos por completar, cambios frente a la vigente y a cuántas personas les quedará pendiente.
- Cancelar una versión programada que todavía no rige.
- Dejar todo en `AdminAuditLog`, con motivo.

**No hace:**
- Editar una versión publicada. Un cambio es siempre una versión nueva: la huella de la vigente es la prueba de lo que aceptaron las personas.
- Publicar con fecha en el pasado. Quien ya entró no aceptó ese texto.
- Crear tipos de documento ni cambiar si son obligatorios, su público o su orden. Pasa pocas veces y cambia lo que la app exige: sigue siendo por SQL o Prisma Studio (ver [Agregar un tipo](../modulos/legal.md#agregar-un-tipo)).
- Retirar un consentimiento opcional: sigue pendiente en el módulo `legal`.

El script `legal:publish` no desaparece: sirve para un entorno nuevo que todavía no tiene una cuenta `ADMIN`. Ahora también deja la publicación en `AdminAuditLog` (con `adminId` vacío y `meta.by = "script"`).

## Permisos

| Permiso | Qué permite |
| --- | --- |
| `legal:read` | Ver el catálogo, las versiones y sus textos |
| `legal:publish` | Revisar, publicar y cancelar versiones |

`ADMIN` tiene los dos. Ver el catálogo no queda registrado: no muestra datos personales, solo conteos.

## Pantallas

### 1. Documentos legales (`/legales`)

Una tabla con cada tipo del catálogo: nombre y código, público, si es obligatorio, versión vigente con su fecha, versiones programadas y la aceptación de la vigente (por ejemplo, "812 de 1.034 · 79 %"). Un tipo inactivo se muestra en gris y sin botón de publicar.

### 2. Un tipo (`/legales/:code`)

Sus versiones, de la más nueva a la más vieja: nombre, estado (vigente, programada, anterior), desde cuándo rige, cuántas personas la aceptaron y quién la publicó (o "script"). Botones para publicar una versión nueva y para cancelar una programada.

### 3. Una versión (`/legales/documentos/:id`)

Datos de la versión (huella SHA-256, fecha, quién la publicó, URL pública) y su texto, en tres pestañas:

- **Como en la app:** el mismo Markdown mínimo que interpreta la app (`parseLegalContent`). Lo que la app no entiende se ve como texto crudo, igual que allá.
- **Markdown:** el texto tal cual, con un botón para descargarlo como `<tipo>-<versión>.md` y guardarlo en `legal/` del repo.
- **Cambios frente a la vigente:** líneas agregadas y quitadas. No aparece si la versión es la vigente.

### 4. Publicar una versión (`/legales/:code/publicar`)

1. **Escribir:** nombre de la versión, el texto (se sube el `.md` del repo o se pega), la URL pública si la hay y cuándo rige: ahora o en una fecha y hora (hora de Colombia).
2. **Revisar:** el backend revisa todo sin guardar nada (`POST /documents/check`) y la pantalla muestra:
   - los errores que impiden publicar, si los hay;
   - los avisos de formato y los datos por completar, con su línea;
   - a cuántas personas les quedará pendiente si el tipo es obligatorio;
   - el texto como lo verá la app y los cambios frente a la vigente.
3. **Publicar:** pide el motivo y, si hubo avisos, una casilla para confirmar que se publica igual.

## Endpoints

Todos bajo `/api/admin/legal`, con el access token del backoffice.

| Método | Ruta | Permiso | Qué hace |
| --- | --- | --- | --- |
| `GET` | `/kinds` | `legal:read` | Catálogo: cada tipo con `current`, `scheduled`, `versionsCount` y `adoption` (`{ eligible, accepted }`, solo para los obligatorios y activos con versión vigente) |
| `GET` | `/kinds/:code` | `legal:read` | El tipo con `versions` (sin el texto), cada una con `status`, `consents` y `createdBy`. 404 si no existe |
| `GET` | `/documents/:id` | `legal:read` | Una versión con `content`, su `kind` y la vigente de su tipo (`current`), para comparar. 404 si no existe |
| `POST` | `/documents/check` | `legal:publish` | Body `{ type, version, content, publishedAt? }`. Revisa lo mismo que publicar, sin guardar. Devuelve el texto normalizado, `contentHash`, `documentTitle`, `warnings`, `current`, `pendingFor` y si queda programada |
| `POST` | `/documents` | `legal:publish` | Body `{ type, version, content, publishedAt?, url?, reason, acknowledgeWarnings? }`. Publica y devuelve la versión (201) |
| `POST` | `/documents/:id/cancel` | `legal:publish` | Body `{ reason }`. Borra una versión programada que todavía no rige |

## Reglas

### Publicar

- El texto se **normaliza** igual que en el script: saltos de línea `\n`, sin espacios al principio ni al final y un salto al terminar. La huella SHA-256 se calcula del texto normalizado, así que el mismo archivo da la misma huella publicado desde el script o desde el backoffice, en Windows o en Linux (`src/legal/legal-content.ts`).
- **Errores** (no se publica):

  | Código | Cuándo |
  | --- | --- |
  | 400 | El tipo no existe o está inactivo |
  | 400 | El texto no empieza con `# Título`, o tiene menos de 100 o más de 300.000 caracteres |
  | 400 | La fecha de vigencia es en el pasado (con 5 minutos de margen: dentro del margen rige desde ahora) o más de un año adelante |
  | 400 | El nombre de la versión no es de 1 a 40 caracteres entre letras sin tildes, números, `.`, `-` y `_` |
  | 400 | Falta el motivo (10 a 500 caracteres), o la URL no es `https://` |
  | 400 `LEGAL_WARNINGS_NOT_ACKNOWLEDGED` | Hubo avisos y no llegó `acknowledgeWarnings: true`. La respuesta trae los avisos |
  | 409 | Ese tipo ya tiene una versión con ese nombre |
  | 409 | El texto es idéntico al de otra versión del mismo tipo: publicarlo pediría aceptarlo otra vez sin que nada cambie |

- **Avisos** (se puede publicar confirmándolos): lo que la app no sabe mostrar y los datos que faltan por llenar. Cada aviso trae su línea y el fragmento que lo causó.

  | Código | Qué detecta |
  | --- | --- |
  | `PLACEHOLDER` | Un dato entre corchetes en mayúsculas: `[RAZÓN SOCIAL]`, `[NIT]`, `[PLAZO A DEFINIR]` |
  | `MULTIPLE_TITLES` | Más de una línea `# ` |
  | `UNSUPPORTED_HEADING` | `###` o más |
  | `CLAUSE_WITHOUT_NUMBER` | Una cláusula `## ` sin número (`## 3. Título`) |
  | `TABLE` | Una tabla |
  | `LINK` | Un enlace `[texto](url)` |
  | `IMAGE` | Una imagen |

  Un borrador para revisión jurídica en development tendrá avisos `PLACEHOLDER`: se publica confirmándolos. En production no debería quedar ninguno.

- **A quiénes les quedará pendiente** (`pendingFor` y `adoption.eligible`): cuentas sin anonimizar y sin desactivar; si el público es `BUSINESS_OWNERS`, solo las que tienen un negocio activo. Es lo mismo que usa `GET /api/legal/pending`.
- La versión se guarda con `createdById` (quién la publicó) y queda `LEGAL_DOCUMENT_PUBLISHED` en `AdminAuditLog`, en la misma transacción, con el motivo y en `meta`: `documentId`, `type`, `version`, `contentHash`, `publishedAt` y cuántos avisos se confirmaron.
- Si el tipo es obligatorio, al llegar su fecha la versión queda pendiente para todos los que aceptaron la anterior, como con el script. La app la muestra al entrar.

### Cancelar una versión programada

- Solo si todavía no rige. Nadie la pudo aceptar, porque la app solo acepta la vigente, así que se borra la fila.
- La revisión de la fecha va en la misma consulta que el borrado: si llega su fecha mientras tanto, responde 409 y no borra nada.
- Queda `LEGAL_DOCUMENT_CANCELLED` en `AdminAuditLog` con el motivo y la huella, la versión y la fecha que tenía.
- Una versión que ya rige o ya rigió no se cancela: para cambiarla se publica otra.

### Los textos en el repositorio

Los textos siguen guardándose en `legal/<tipo>/<versión>.md`: el repositorio es la historia del texto y el lugar donde lo revisa el abogado. El flujo recomendado:

1. El borrador o la versión definitiva se guarda en el repo, como hasta ahora.
2. Se publica desde el backoffice subiendo ese archivo.
3. La huella que muestra el backoffice es la misma que da el archivo, así que cualquiera puede comprobar que lo publicado es lo del repo.

Si alguien publica pegando el texto, puede descargarlo desde la versión publicada y guardarlo en el repo.

## Modelos

| Cambio | Para qué |
| --- | --- |
| `LegalDocument.createdById String?` | Quién publicó la versión. `null` en las publicadas con el script. Sin llave foránea, como `DataRequest.createdById`: la cuenta se anonimiza, no se borra |
| `AdminAction`: `LEGAL_DOCUMENT_PUBLISHED`, `LEGAL_DOCUMENT_CANCELLED` | El historial de publicaciones y cancelaciones |

Migración `20261201120000_backoffice_legal`.

## Pruebas

**Unitarias** (`src/legal/legal-content.spec.ts`, 4 pruebas): la misma huella con saltos de Windows y de Linux, el título y cada aviso con su línea.

**Con base real** (`test/admin-legal.db-spec.ts`, 13 pruebas):

- Sin sesión del backoffice, o con un token de la app, responde 401.
- El catálogo trae la vigente, las programadas y la adopción, sin contar cuentas anonimizadas ni desactivadas, y solo dueños de negocios activos para `BUSINESS_OWNERS`.
- Versiones de un tipo con su estado y quién las publicó; una versión con su texto y la vigente.
- Revisar devuelve huella, avisos y `pendingFor` sin guardar nada ni dejar registro.
- Publicar: rige de una vez, aparece en `GET /api/legal/current`, queda pendiente para quien aceptó la anterior y en el historial; programada, no cambia la vigente; con avisos exige confirmarlos; rechaza una versión repetida y un texto idéntico aunque cambien los saltos de línea; cada error, con su mensaje en español.
- Cancelar: borra una programada y deja su huella en el historial; no cancela una que ya rige.

## Decisiones (2026-12-01)

| Tema | Decisión | Por qué |
| --- | --- | --- |
| Revisar antes de publicar | Un endpoint aparte que valida todo sin guardar | La pantalla muestra los problemas y los cambios antes de pedir el motivo, y no hay dos copias de las reglas (backend y frontend) |
| Avisos | No bloquean, pero exigen confirmarlos | En development se publican borradores con datos entre corchetes para revisarlos en la app. En production, la casilla obliga a leerlos |
| Texto idéntico | Se rechaza | Pediría a todas las personas aceptar otra vez algo que no cambió |
| Fecha en el pasado | Se rechaza | Diría que el texto regía cuando nadie lo había visto |
| Cancelar | Solo las programadas, borrando la fila | Nadie las aceptó. El historial guarda la huella |
| Catálogo | Sigue fuera del backoffice | Agregar un tipo o volverlo obligatorio cambia lo que exige la app y pasa muy pocas veces |
| Comparar versiones | En el frontend, línea por línea | Los textos son cortos y no hace falta otra dependencia |
