import { AdminAction, LegalAudience, Role } from '@prisma/client';
import request, { Response } from 'supertest';
import {
  createBusiness,
  createLegalDocument,
  createUser,
} from './db/factories';
import { createTestApp, resetDatabase, TestApp } from './db/test-app';

/**
 * Etapa 2 del backoffice: documentos legales por HTTP contra la base de
 * pruebas (`appuntao_test`). Ver docs/backoffice/etapa-2.md.
 */

type Body = Record<string, any>;
const body = (res: Response) => res.body as Body;
const list = (res: Response) => res.body as Body[];
const field = (value: unknown) => value as Body;
const HOUR = 60 * 60 * 1000;
const ago = (ms: number) => new Date(Date.now() - ms);
const ahead = (ms: number) => new Date(Date.now() + ms);

/** Un texto con el formato de la app, distinto en cada llamada. */
let n = 0;
const goodText = (title = 'Términos y condiciones') => {
  n += 1;
  return [
    `# ${title}`,
    '',
    `Introducción de la versión ${n}. Este texto regula el uso de la app.`,
    '',
    '## 1. Objeto',
    '',
    'La app permite llevar el fiado de un negocio y sus pagos.',
    '',
    '- Correo: soporte@appuntao.com',
  ].join('\r\n');
};

describe('Backoffice · documentos legales (base real)', () => {
  let t: TestApp;

  beforeAll(async () => {
    t = await createTestApp();
  });

  afterAll(async () => {
    await t.close();
  });

  const api = () => request(t.app.getHttpServer());

  /**
   * TERMINOS (obligatorio, v1 vigente), NEGOCIOS (obligatorio, para dueños),
   * OPCIONAL y VIEJO (inactivo). Rosa aceptó TERMINOS v1; Juan no. Juan es
   * dueño de un negocio. Hay además una cuenta anonimizada y una desactivada,
   * que no cuentan.
   */
  async function scenario() {
    await resetDatabase(t.prisma);
    t.resetLimits();
    const admin = await createUser(t.prisma, 'Ada', { role: Role.ADMIN });
    const rosa = await createUser(t.prisma, 'Rosa');
    const juan = await createUser(t.prisma, 'Juan');
    await createUser(t.prisma, 'Ida', { anonymizedAt: new Date() });
    await createUser(t.prisma, 'Leo', { inactivatedAt: new Date() });
    await createBusiness(t.prisma, juan.id);

    const terms = (await createLegalDocument(t.prisma, {
      code: 'TERMINOS',
      version: 'v1',
      publishedAt: ago(48 * HOUR),
    }))!;
    await createLegalDocument(t.prisma, {
      code: 'NEGOCIOS',
      audience: LegalAudience.BUSINESS_OWNERS,
      version: 'v1',
    });
    await createLegalDocument(t.prisma, {
      code: 'OPCIONAL',
      required: false,
      version: 'v1',
    });
    await createLegalDocument(t.prisma, { code: 'VIEJO', version: null });
    await t.prisma.legalDocumentKind.update({
      where: { code: 'VIEJO' },
      data: { active: false },
    });
    await t.prisma.userConsent.create({
      data: { userId: rosa.id, documentId: terms.id },
    });

    const token = await t.adminTokenFor(admin);
    const as = {
      get: (url: string) =>
        api().get(url).set('Authorization', `Bearer ${token}`),
      post: (url: string, data: object = {}) =>
        api().post(url).set('Authorization', `Bearer ${token}`).send(data),
    };
    return { admin, rosa, juan, terms, as };
  }

  const auditOf = (action: AdminAction) =>
    t.prisma.adminAuditLog.findMany({ where: { action } });

  describe('acceso', () => {
    it('sin sesión del backoffice no entra, ni con el token de la app', async () => {
      const { rosa } = await scenario();
      await api().get('/api/admin/legal/kinds').expect(401);
      const appToken = await t.tokenFor(rosa);
      await api()
        .get('/api/admin/legal/kinds')
        .set('Authorization', `Bearer ${appToken}`)
        .expect(401);
    });
  });

  describe('GET /api/admin/legal/kinds', () => {
    it('cada tipo con su vigente, sus programadas y cuántos la aceptaron', async () => {
      const { as, terms } = await scenario();
      await createLegalDocument(t.prisma, {
        code: 'TERMINOS',
        version: 'v2',
        publishedAt: ahead(24 * HOUR),
      });

      const res = await as.get('/api/admin/legal/kinds').expect(200);
      const byCode: Record<string, Body> = Object.fromEntries(
        list(res).map((k) => [k.code as string, k]),
      );

      expect(byCode.TERMINOS.current).toMatchObject({
        id: terms.id,
        version: 'v1',
        status: 'CURRENT',
        consents: 1,
      });
      expect(
        (byCode.TERMINOS.scheduled as Body[]).map((v) => v.version as string),
      ).toEqual(['v2']);
      expect(byCode.TERMINOS.versionsCount).toBe(2);
      // Ada, Rosa y Juan: la anonimizada y la desactivada no cuentan.
      expect(byCode.TERMINOS.adoption).toEqual({ eligible: 3, accepted: 1 });
      // Solo a Juan, que tiene negocio, se le exige.
      expect(byCode.NEGOCIOS.adoption).toEqual({ eligible: 1, accepted: 0 });
      // Los opcionales y los inactivos no tienen adopción.
      expect(byCode.OPCIONAL.adoption).toBeNull();
      expect(byCode.VIEJO).toMatchObject({ active: false, current: null });
      // No trae el texto.
      expect(field(byCode.TERMINOS.current).content).toBeUndefined();
    });
  });

  describe('GET kinds/:code y documents/:id', () => {
    it('las versiones de un tipo, con su estado y quién la publicó', async () => {
      const { as, admin } = await scenario();
      await as
        .post('/api/admin/legal/documents', {
          type: 'TERMINOS',
          version: 'v2',
          content: goodText(),
          reason: 'Versión revisada por el abogado',
        })
        .expect(201);

      const res = await as.get('/api/admin/legal/kinds/TERMINOS').expect(200);
      expect(
        (body(res).versions as Body[]).map((v): unknown[] => [
          v.version,
          v.status,
          (v.createdBy as Body | null)?.id ?? null,
        ]),
      ).toEqual([
        ['v2', 'CURRENT', admin.id],
        ['v1', 'PREVIOUS', null],
      ]);
      await as.get('/api/admin/legal/kinds/NO_EXISTE').expect(404);
    });

    it('una versión con su texto y la vigente para comparar', async () => {
      const { as, terms } = await scenario();
      const created = body(
        await as
          .post('/api/admin/legal/documents', {
            type: 'TERMINOS',
            version: 'v2',
            content: goodText(),
            publishedAt: ahead(HOUR).toISOString(),
            reason: 'Programada para mañana',
          })
          .expect(201),
      );

      const res = await as
        .get(`/api/admin/legal/documents/${created.id}`)
        .expect(200);
      expect(body(res)).toMatchObject({
        version: 'v2',
        status: 'SCHEDULED',
        kind: { code: 'TERMINOS' },
        current: { id: terms.id, version: 'v1' },
      });
      expect(body(res).content).toMatch(/^# Términos/);
    });
  });

  describe('POST /api/admin/legal/documents/check', () => {
    it('devuelve huella, avisos y a cuántos les quedará pendiente, sin guardar nada', async () => {
      const { as } = await scenario();
      const content = `${goodText()}\r\n\r\nResponsable: [RAZÓN SOCIAL]`;

      const res = await as
        .post('/api/admin/legal/documents/check', {
          type: 'TERMINOS',
          version: 'v2',
          content,
        })
        .expect(200);

      expect(body(res)).toMatchObject({
        type: 'TERMINOS',
        documentTitle: 'Términos y condiciones',
        scheduled: false,
        pendingFor: 3,
        current: { version: 'v1' },
      });
      expect(body(res).content).not.toContain('\r');
      expect(body(res).contentHash).toMatch(/^[0-9a-f]{64}$/);
      expect(
        (body(res).warnings as Body[]).map((w) => w.code as string),
      ).toEqual(['PLACEHOLDER']);
      expect(
        await t.prisma.legalDocument.count({ where: { type: 'TERMINOS' } }),
      ).toBe(1);
      expect(await t.prisma.adminAuditLog.count()).toBe(0);
    });

    it('un opcional no deja nada pendiente', async () => {
      const { as } = await scenario();
      const res = await as
        .post('/api/admin/legal/documents/check', {
          type: 'OPCIONAL',
          version: 'v2',
          content: goodText('Publicidad'),
        })
        .expect(200);
      expect(body(res).pendingFor).toBeNull();
    });
  });

  describe('POST /api/admin/legal/documents', () => {
    it('publica: rige de una vez, queda pendiente para quien aceptó la anterior y en el historial', async () => {
      const { as, admin, rosa } = await scenario();

      const res = await as
        .post('/api/admin/legal/documents', {
          type: 'TERMINOS',
          version: '2026-12',
          content: goodText(),
          reason: 'Versión revisada por el abogado',
        })
        .expect(201);

      expect(body(res)).toMatchObject({
        version: '2026-12',
        status: 'CURRENT',
        consents: 0,
        createdBy: { id: admin.id },
      });
      const saved = await t.prisma.legalDocument.findUniqueOrThrow({
        where: { id: body(res).id as string },
      });
      expect(saved.createdById).toBe(admin.id);
      expect(saved.content).not.toContain('\r');

      const current = await api()
        .get('/api/legal/current?audience=ALL_USERS')
        .expect(200);
      expect(list(current).find((d) => d.type === 'TERMINOS')?.version).toBe(
        '2026-12',
      );

      const rosaToken = await t.tokenFor(rosa);
      const pending = await api()
        .get('/api/legal/pending')
        .set('Authorization', `Bearer ${rosaToken}`)
        .expect(200);
      expect(list(pending).map((d) => d.version as string)).toEqual([
        '2026-12',
      ]);

      const [log] = await auditOf(AdminAction.LEGAL_DOCUMENT_PUBLISHED);
      expect(log).toMatchObject({
        adminId: admin.id,
        reason: 'Versión revisada por el abogado',
        meta: {
          documentId: saved.id,
          type: 'TERMINOS',
          version: '2026-12',
          contentHash: saved.contentHash,
        },
      });
    });

    it('programada: no cambia la vigente hasta su fecha', async () => {
      const { as } = await scenario();
      const res = await as
        .post('/api/admin/legal/documents', {
          type: 'TERMINOS',
          version: 'v2',
          content: goodText(),
          publishedAt: ahead(24 * HOUR).toISOString(),
          reason: 'Rige desde mañana',
        })
        .expect(201);
      expect(body(res).status).toBe('SCHEDULED');

      const current = await api().get('/api/legal/current').expect(200);
      expect(list(current).find((d) => d.type === 'TERMINOS')?.version).toBe(
        'v1',
      );
    });

    it('con avisos exige confirmarlos', async () => {
      const { as } = await scenario();
      const data = {
        type: 'TERMINOS',
        version: 'v2',
        content: `${goodText()}\n\n### Subtítulo\n\nNIT [NIT]`,
        reason: 'Borrador para revisión',
      };

      const res = await as.post('/api/admin/legal/documents', data).expect(400);
      expect(body(res).error).toBe('LEGAL_WARNINGS_NOT_ACKNOWLEDGED');
      expect(
        (body(res).warnings as Body[]).map((w) => w.code as string),
      ).toEqual(['UNSUPPORTED_HEADING', 'PLACEHOLDER']);

      await as
        .post('/api/admin/legal/documents', {
          ...data,
          acknowledgeWarnings: true,
        })
        .expect(201);
      const [log] = await auditOf(AdminAction.LEGAL_DOCUMENT_PUBLISHED);
      expect((log.meta as Body).warnings).toBe(2);
    });

    it('rechaza una versión que ya existe y un texto idéntico a otra versión', async () => {
      const { as } = await scenario();
      const content = goodText();
      await as
        .post('/api/admin/legal/documents', {
          type: 'TERMINOS',
          version: 'v2',
          content,
          reason: 'Primera publicación',
        })
        .expect(201);

      const taken = await as
        .post('/api/admin/legal/documents', {
          type: 'TERMINOS',
          version: 'v2',
          content: goodText(),
          reason: 'Otra con el mismo nombre',
        })
        .expect(409);
      expect(body(taken).message).toContain('ya tiene una versión v2');

      // Mismo texto con otros saltos de línea y espacios: misma huella.
      const same = await as
        .post('/api/admin/legal/documents', {
          type: 'TERMINOS',
          version: 'v3',
          content: `\n${content.replace(/\r\n/g, '\n')}\n\n`,
          reason: 'El mismo texto otra vez',
        })
        .expect(409);
      expect(body(same).message).toContain('idéntico al de la versión v2');
    });

    it('rechaza lo que no se puede publicar, con mensajes en español', async () => {
      const { as } = await scenario();
      const base = {
        type: 'TERMINOS',
        version: 'v2',
        content: goodText(),
        reason: 'Motivo suficiente',
      };
      const cases: [object, number, string][] = [
        [{ type: 'NO_EXISTE' }, 400, 'Ese tipo de documento no existe'],
        [{ type: 'VIEJO' }, 400, 'está inactivo'],
        [
          { content: `Sin título\n\n${goodText()}` },
          400,
          'debe empezar con el título',
        ],
        [
          { publishedAt: ago(HOUR).toISOString() },
          400,
          'no puede ser en el pasado',
        ],
        [
          { publishedAt: ahead(400 * 24 * HOUR).toISOString() },
          400,
          'hasta un año adelante',
        ],
        [{ version: 'v 2 con espacios' }, 400, 'La versión debe tener'],
        [{ reason: 'corto' }, 400, 'El motivo debe tener'],
        [{ content: '# Corto' }, 400, 'entre 100 y 300.000'],
        [{ url: 'http://appuntao.com' }, 400, 'https://'],
      ];

      for (const [change, status, message] of cases) {
        const res = await as
          .post('/api/admin/legal/documents', { ...base, ...change })
          .expect(status);
        expect(JSON.stringify(body(res).message)).toContain(message);
      }
      expect(
        await t.prisma.legalDocument.count({ where: { type: 'TERMINOS' } }),
      ).toBe(1);
      expect(await t.prisma.adminAuditLog.count()).toBe(0);
    });
  });

  describe('POST /api/admin/legal/documents/:id/cancel', () => {
    it('cancela una programada: se borra y el historial guarda su huella', async () => {
      const { as, admin } = await scenario();
      const created = body(
        await as
          .post('/api/admin/legal/documents', {
            type: 'TERMINOS',
            version: 'v2',
            content: goodText(),
            publishedAt: ahead(24 * HOUR).toISOString(),
            reason: 'Programada para mañana',
          })
          .expect(201),
      );

      await as
        .post(`/api/admin/legal/documents/${created.id}/cancel`, {
          reason: 'El abogado pidió otro cambio',
        })
        .expect(200);

      expect(
        await t.prisma.legalDocument.findUnique({
          where: { id: created.id as string },
        }),
      ).toBeNull();
      const [log] = await auditOf(AdminAction.LEGAL_DOCUMENT_CANCELLED);
      expect(log).toMatchObject({
        adminId: admin.id,
        reason: 'El abogado pidió otro cambio',
        meta: {
          documentId: created.id as string,
          version: 'v2',
          contentHash: created.contentHash as string,
        },
      });
    });

    it('no cancela una que ya rige', async () => {
      const { as, terms } = await scenario();
      const res = await as
        .post(`/api/admin/legal/documents/${terms.id}/cancel`, {
          reason: 'Quiero borrar la vigente',
        })
        .expect(409);
      expect(body(res).message).toContain('ya rige o ya rigió');
      expect(
        await t.prisma.legalDocument.findUnique({ where: { id: terms.id } }),
      ).not.toBeNull();
      expect(await auditOf(AdminAction.LEGAL_DOCUMENT_CANCELLED)).toEqual([]);
    });
  });
});
