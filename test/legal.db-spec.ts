import { LegalAudience } from '@prisma/client';
import request, { Response } from 'supertest';
import {
  createBusiness,
  createLegalDocument,
  createUser,
} from './db/factories';
import { asMember, createTestApp, resetDatabase, TestApp } from './db/test-app';

/**
 * Legal por HTTP contra la base de pruebas (`appuntao_test`): qué versión
 * está vigente, qué le falta aceptar a cada persona y aceptarlos. Ver
 * docs/pruebas.md.
 */

type Body = Record<string, any>;
const body = (res: Response) => res.body as Body;
const ago = (ms: number) => new Date(Date.now() - ms);
const HOUR = 60 * 60 * 1000;

describe('Legal (base real)', () => {
  let t: TestApp;

  beforeAll(async () => {
    t = await createTestApp();
  });

  afterAll(async () => {
    await t.close();
  });

  const api = () => request(t.app.getHttpServer());

  /**
   * Términos (v1 y v2), privacidad, un documento opcional, uno para negocios
   * y uno de un tipo desactivado. Además, una v3 de términos que se publica
   * mañana.
   */
  async function scenario() {
    await resetDatabase(t.prisma);
    t.resetLimits();
    const termsV1 = await createLegalDocument(t.prisma, {
      code: 'TERMINOS',
      version: '1.0',
      publishedAt: ago(48 * HOUR),
    });
    const termsV2 = await createLegalDocument(t.prisma, {
      code: 'TERMINOS',
      version: '2.0',
      publishedAt: ago(HOUR),
    });
    await createLegalDocument(t.prisma, {
      code: 'TERMINOS',
      version: '3.0',
      publishedAt: new Date(Date.now() + 24 * HOUR),
    });
    const privacy = await createLegalDocument(t.prisma, { code: 'PRIVACIDAD' });
    const marketing = await createLegalDocument(t.prisma, {
      code: 'PUBLICIDAD',
      required: false,
    });
    const business = await createLegalDocument(t.prisma, {
      code: 'NEGOCIOS',
      audience: LegalAudience.BUSINESS_OWNERS,
    });
    const retired = await createLegalDocument(t.prisma, { code: 'VIEJO' });
    await t.prisma.legalDocumentKind.update({
      where: { code: 'VIEJO' },
      data: { active: false },
    });

    const user = await createUser(t.prisma, 'Rosa');
    return {
      termsV1: termsV1!,
      termsV2: termsV2!,
      privacy: privacy!,
      marketing: marketing!,
      business: business!,
      retired: retired!,
      user,
      asUser: asMember(t.app, await t.tokenFor(user), ''),
    };
  }

  const ids = (res: Response) =>
    (res.body as Body[]).map((d) => d.id as string).sort();

  describe('GET /api/legal/current', () => {
    it('la versión más reciente ya publicada de cada tipo activo, sin iniciar sesión', async () => {
      const s = await scenario();

      const res = await api().get('/api/legal/current').expect(200);

      expect(ids(res)).toEqual(
        [s.termsV2.id, s.privacy.id, s.marketing.id, s.business.id].sort(),
      );
      const terms = (res.body as Body[]).find((d) => d.id === s.termsV2.id)!;
      expect(terms).toMatchObject({
        type: 'TERMINOS',
        version: '2.0',
        title: 'Documento TERMINOS',
        audience: LegalAudience.ALL_USERS,
        required: true,
      });
    });

    it('audience filtra por público; otro valor responde 400', async () => {
      const s = await scenario();

      const owners = await api()
        .get('/api/legal/current?audience=BUSINESS_OWNERS')
        .expect(200);

      expect(ids(owners)).toEqual([s.business.id]);
      await api().get('/api/legal/current?audience=TODOS').expect(400);
    });
  });

  describe('GET /api/legal/pending y POST /api/legal/accept', () => {
    it('a una persona sin negocios le faltan solo los obligatorios para todos', async () => {
      const s = await scenario();

      const res = await s.asUser.get('/api/legal/pending').expect(200);

      expect(ids(res)).toEqual([s.termsV2.id, s.privacy.id].sort());
    });

    it('a quien tiene un negocio activo también le faltan los de negocios; uno cerrado no cuenta', async () => {
      const s = await scenario();
      const owned = await createBusiness(t.prisma, s.user.id);

      const res = await s.asUser.get('/api/legal/pending').expect(200);
      expect(ids(res)).toContain(s.business.id);

      await t.prisma.business.update({
        where: { id: owned.id },
        data: { inactivatedAt: new Date() },
      });
      const closed = await s.asUser.get('/api/legal/pending').expect(200);
      expect(ids(closed)).not.toContain(s.business.id);
    });

    it('aceptar los vigentes los saca de pendientes; repetirlo no duplica la aceptación', async () => {
      const s = await scenario();
      const accept = () =>
        s.asUser.post('/api/legal/accept', {
          documentIds: [s.termsV2.id, s.privacy.id],
        });

      const res = await accept().expect(201);
      await accept().expect(201);

      expect(res.body).toEqual([]);
      expect(
        await t.prisma.userConsent.count({ where: { userId: s.user.id } }),
      ).toBe(2);
    });

    it('aceptar una versión vieja, una de un tipo desactivado o una inventada responde 400 y no guarda nada', async () => {
      const s = await scenario();

      for (const documentId of [
        s.termsV1.id,
        s.retired.id,
        '00000000-0000-4000-8000-000000000000',
      ]) {
        await s.asUser
          .post('/api/legal/accept', { documentIds: [documentId] })
          .expect(400);
      }
      await s.asUser.post('/api/legal/accept', { documentIds: [] }).expect(400);

      expect(
        await t.prisma.userConsent.count({ where: { userId: s.user.id } }),
      ).toBe(0);
    });

    it('al publicarse una versión nueva, vuelve a quedar pendiente y el login la avisa', async () => {
      const s = await scenario();
      await createUser(t.prisma, 'Ana', {
        email: 'ana@test.appuntao',
        password: 'clave-segura-1',
      });
      const login = () =>
        api().post('/api/auth/login').send({
          identifier: 'ana@test.appuntao',
          password: 'clave-segura-1',
          deviceId: 'device-1234',
        });
      const ana = body(await login().expect(201));
      const asAna = asMember(t.app, ana.accessToken as string, '');
      await asAna
        .post('/api/legal/accept', {
          documentIds: [s.termsV2.id, s.privacy.id],
        })
        .expect(201);
      expect(body(await login().expect(201)).pendingLegalDocuments).toEqual([]);

      const v4 = await createLegalDocument(t.prisma, {
        code: 'TERMINOS',
        version: '4.0',
        publishedAt: ago(1000),
      });

      expect(ids(await asAna.get('/api/legal/pending').expect(200))).toEqual([
        v4!.id,
      ]);
      expect(body(await login().expect(201)).pendingLegalDocuments).toEqual([
        {
          id: v4!.id,
          type: 'TERMINOS',
          version: '4.0',
          title: 'Documento TERMINOS',
        },
      ]);
    });

    it('sin sesión, pending y accept responden 401', async () => {
      await scenario();
      await api().get('/api/legal/pending').expect(401);
      await api()
        .post('/api/legal/accept')
        .send({ documentIds: [] })
        .expect(401);
    });
  });
});
