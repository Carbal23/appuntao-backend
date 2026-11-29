import {
  AdminAction,
  AuthLogEvent,
  BusinessUserRole,
  InactivationSource,
  Role,
} from '@prisma/client';
import request, { Response } from 'supertest';
import {
  addMember,
  createBusiness,
  createDebtor,
  createUser,
} from './db/factories';
import { AdminAuditService } from 'src/admin/audit/admin-audit.service';
import { createTestApp, resetDatabase, TestApp } from './db/test-app';

/**
 * Backoffice por HTTP contra la base de pruebas (`appuntao_test`). Ver
 * docs/backoffice/etapa-1.md y docs/pruebas.md.
 */

type Body = Record<string, any>;
const body = (res: Response) => res.body as Body;
const PASSWORD = 'clave-segura-1';
const ORIGIN = 'https://backoffice.test.appuntao';
const COOKIE = 'appuntao_admin_rt';

/** El valor de la cookie del backoffice en la respuesta, si la puso. */
const cookieFrom = (res: Response): string | undefined => {
  const header = res.headers['set-cookie'] as unknown as string[] | undefined;
  const line = header?.find((c) => c.startsWith(`${COOKIE}=`));
  const value = line?.split(';')[0].slice(COOKIE.length + 1);
  return value ? decodeURIComponent(value) : undefined;
};

const rawCookieLine = (res: Response) =>
  (res.headers['set-cookie'] as unknown as string[] | undefined)?.find((c) =>
    c.startsWith(`${COOKIE}=`),
  );

describe('Backoffice (base real)', () => {
  let t: TestApp;

  beforeAll(async () => {
    process.env.CORS_ORIGINS = ORIGIN;
    t = await createTestApp();
  });

  afterAll(async () => {
    await t.close();
    delete process.env.CORS_ORIGINS;
  });

  const api = () => request(t.app.getHttpServer());

  async function scenario() {
    await resetDatabase(t.prisma);
    t.resetLimits();
    t.emails.length = 0;
    const admin = await createUser(t.prisma, 'Ada', {
      password: PASSWORD,
      email: 'ada@test.appuntao',
      role: Role.ADMIN,
    });
    const user = await createUser(t.prisma, 'Rosa', {
      password: PASSWORD,
      email: 'rosa@test.appuntao',
    });
    return { admin, user };
  }

  const login = (email: string, password = PASSWORD) =>
    api()
      .post('/api/admin/auth/login')
      .set('Origin', ORIGIN)
      .send({ email, password });

  const refresh = (cookie?: string) => {
    const req = api().post('/api/admin/auth/refresh').set('Origin', ORIGIN);
    return cookie ? req.set('Cookie', `${COOKIE}=${cookie}`) : req;
  };

  const me = (token: string) =>
    api().get('/api/admin/auth/me').set('Authorization', `Bearer ${token}`);

  const events = async (userId: string) =>
    (
      await t.prisma.authLog.findMany({
        where: { userId },
        orderBy: { createdAt: 'asc' },
        select: { event: true, reason: true },
      })
    ).map((e) => (e.reason ? `${e.event}:${e.reason}` : e.event));

  describe('POST /api/admin/auth/login', () => {
    it('un ADMIN entra: access token en el cuerpo y refresh token solo en la cookie', async () => {
      const { admin } = await scenario();

      const res = await login(' ADA@test.appuntao ').expect(200);

      expect(body(res).accessToken).toEqual(expect.any(String));
      expect(body(res).accessTokenExpiresIn).toBe('15m');
      expect(body(res).refreshToken).toBeUndefined();
      expect(body(res).admin).toMatchObject({ id: admin.id, role: 'ADMIN' });
      expect((body(res).admin as Body).permissions).toContain('people:read');
      const line = rawCookieLine(res)!;
      expect(line).toMatch(/HttpOnly/i);
      expect(line).toMatch(/Path=\/api\/admin\/auth/);
      expect(line).toMatch(/SameSite=Strict/i);

      const tokens = await t.prisma.refreshToken.findMany({
        where: { userId: admin.id },
      });
      expect(tokens).toHaveLength(1);
      expect(tokens[0].audience).toBe('BACKOFFICE');
      // 8 horas desde el login.
      const hours = (tokens[0].expiresAt.getTime() - Date.now()) / 3_600_000;
      expect(hours).toBeGreaterThan(7.9);
      expect(hours).toBeLessThanOrEqual(8);
      expect(await events(admin.id)).toEqual([
        AuthLogEvent.BACKOFFICE_LOGIN_SUCCESS,
      ]);
    });

    it('una cuenta USER con la contraseña correcta recibe el mismo 401 que una contraseña equivocada', async () => {
      const { user, admin } = await scenario();

      const notAdmin = await login('rosa@test.appuntao').expect(401);
      const wrong = await login('ada@test.appuntao', 'otra-clave-9').expect(
        401,
      );

      expect(body(notAdmin).message).toBe(body(wrong).message);
      expect(cookieFrom(notAdmin)).toBeUndefined();
      expect(await events(user.id)).toEqual([
        `${AuthLogEvent.BACKOFFICE_LOGIN_FAILED}:NOT_ADMIN`,
      ]);
      expect(await events(admin.id)).toEqual([
        `${AuthLogEvent.BACKOFFICE_LOGIN_FAILED}:INVALID_CREDENTIALS`,
      ]);
    });

    it('un ADMIN desactivado no entra y queda el motivo real', async () => {
      const { admin } = await scenario();
      await t.prisma.user.update({
        where: { id: admin.id },
        data: {
          inactivatedAt: new Date(),
          inactivatedBy: InactivationSource.ADMIN,
        },
      });

      await login('ada@test.appuntao').expect(401);

      expect(await events(admin.id)).toEqual([
        `${AuthLogEvent.BACKOFFICE_LOGIN_FAILED}:ACCOUNT_DISABLED`,
      ]);
    });

    it('rechaza un Origin que no está en CORS_ORIGINS y acepta peticiones sin Origin', async () => {
      await scenario();

      await api()
        .post('/api/admin/auth/login')
        .set('Origin', 'https://otro-sitio.test')
        .send({ email: 'ada@test.appuntao', password: PASSWORD })
        .expect(403);
      await api()
        .post('/api/admin/auth/login')
        .send({ email: 'ada@test.appuntao', password: PASSWORD })
        .expect(200);
    });

    it('limita a 5 intentos por minuto por IP + correo', async () => {
      await scenario();
      for (let i = 0; i < 5; i++) {
        await login('ada@test.appuntao', 'mal-clave-1').expect(401);
      }
      await login('ADA@test.appuntao').expect(429);
    });
  });

  describe('Los tokens no se cruzan', () => {
    it('un access token de la app no sirve en el backoffice, ni uno del backoffice en la app', async () => {
      const { admin } = await scenario();
      const appToken = await t.tokenFor(admin);
      const adminToken = await t.adminTokenFor(admin);

      await me(appToken).expect(401);
      await me(adminToken).expect(200);
      await api()
        .get('/api/users/me/dashboard')
        .set('Authorization', `Bearer ${adminToken}`)
        .expect(401);
      await api()
        .get('/api/users/me/dashboard')
        .set('Authorization', `Bearer ${appToken}`)
        .expect(200);
    });

    it('el refresh token del backoffice no sirve en /api/auth/refresh, ni el de la app en el backoffice', async () => {
      await scenario();
      const adminCookie = cookieFrom(await login('ada@test.appuntao'))!;
      const appLogin = await api()
        .post('/api/auth/login')
        .send({
          identifier: 'ada@test.appuntao',
          password: PASSWORD,
          deviceId: 'device-1234-abcd',
        })
        .expect(201);

      await api()
        .post('/api/auth/refresh')
        .set('x-refresh-token', adminCookie)
        .expect(401);
      await refresh(body(appLogin).refreshToken as string).expect(401);

      // Cada uno sigue sirviendo donde corresponde.
      await refresh(adminCookie).expect(200);
      await api()
        .post('/api/auth/refresh')
        .set('x-refresh-token', body(appLogin).refreshToken as string)
        .expect(201);
    });

    it('el login de la app en un dispositivo no cierra la sesión del backoffice', async () => {
      const { admin } = await scenario();
      await login('ada@test.appuntao');
      await api()
        .post('/api/auth/login')
        .send({
          identifier: 'ada@test.appuntao',
          password: PASSWORD,
          deviceId: 'device-1234-abcd',
        })
        .expect(201);

      const audiences = await t.prisma.refreshToken.findMany({
        where: { userId: admin.id },
        select: { audience: true },
      });
      expect(audiences.map((a) => a.audience).sort()).toEqual([
        'APP',
        'BACKOFFICE',
      ]);
    });
  });

  describe('POST /api/admin/auth/refresh', () => {
    it('rota la cookie y conserva el vencimiento de la sesión', async () => {
      const { admin } = await scenario();
      const first = cookieFrom(await login('ada@test.appuntao'))!;
      const before = await t.prisma.refreshToken.findFirstOrThrow({
        where: { userId: admin.id },
      });

      const res = await refresh(first).expect(200);
      const second = cookieFrom(res)!;

      expect(second).toBeDefined();
      expect(second).not.toBe(first);
      expect(body(res).accessToken).toEqual(expect.any(String));
      await me(body(res).accessToken as string).expect(200);
      const current = await t.prisma.refreshToken.findFirstOrThrow({
        where: { userId: admin.id, rotatedAt: null },
      });
      expect(current.expiresAt.getTime()).toBe(before.expiresAt.getTime());
      expect(body(res).sessionExpiresAt).toBe(before.expiresAt.toISOString());
    });

    it('sin cookie responde 401', async () => {
      await scenario();
      await refresh().expect(401);
    });

    it('reusar una cookie ya rotada, pasado el margen, cierra la sesión', async () => {
      const { admin } = await scenario();
      const first = cookieFrom(await login('ada@test.appuntao'))!;
      const second = cookieFrom(await refresh(first).expect(200))!;
      await t.prisma.refreshToken.updateMany({
        where: { userId: admin.id, rotatedAt: { not: null } },
        data: { rotatedAt: new Date(Date.now() - 60_000) },
      });

      const reused = await refresh(first).expect(401);

      // La cookie inválida se borra.
      expect(rawCookieLine(reused)).toMatch(/Expires=Thu, 01 Jan 1970/);
      await refresh(second).expect(401);
      expect(await t.prisma.refreshToken.count()).toBe(0);
      expect(await events(admin.id)).toContain(
        AuthLogEvent.REFRESH_TOKEN_REUSED,
      );
    });

    it('una sesión vencida no se renueva', async () => {
      const { admin } = await scenario();
      const cookie = cookieFrom(await login('ada@test.appuntao'))!;
      await t.prisma.refreshToken.updateMany({
        where: { userId: admin.id },
        data: { expiresAt: new Date(Date.now() - 1000) },
      });

      await refresh(cookie).expect(401);
    });

    it('si la cuenta deja de ser ADMIN, no renueva ni sirve su access token', async () => {
      const { admin } = await scenario();
      const res = await login('ada@test.appuntao');
      await t.prisma.user.update({
        where: { id: admin.id },
        data: { role: Role.USER },
      });

      await me(body(res).accessToken as string).expect(401);
      await refresh(cookieFrom(res)).expect(401);
    });
  });

  describe('POST /api/admin/auth/logout', () => {
    it('cierra la sesión, borra la cookie y la cookie deja de servir', async () => {
      const { admin } = await scenario();
      const cookie = cookieFrom(await login('ada@test.appuntao'))!;

      const res = await api()
        .post('/api/admin/auth/logout')
        .set('Origin', ORIGIN)
        .set('Cookie', `${COOKIE}=${cookie}`)
        .expect(200);

      expect(rawCookieLine(res)).toMatch(/Expires=Thu, 01 Jan 1970/);
      await refresh(cookie).expect(401);
      expect(await events(admin.id)).toEqual([
        AuthLogEvent.BACKOFFICE_LOGIN_SUCCESS,
        AuthLogEvent.BACKOFFICE_LOGOUT,
      ]);
    });

    it('sin cookie o con una que no sirve responde 200 igual', async () => {
      await scenario();
      await api().post('/api/admin/auth/logout').expect(200);
      await api()
        .post('/api/admin/auth/logout')
        .set('Cookie', `${COOKIE}=basura`)
        .expect(200);
    });
  });

  describe('tokensValidAfter', () => {
    it('los access tokens emitidos antes dejan de servir, en la app y en el backoffice', async () => {
      const { admin, user } = await scenario();
      const appToken = await t.tokenFor(user);
      const adminToken = await t.adminTokenFor(admin);
      const later = new Date(Date.now() + 2000);
      await t.prisma.user.updateMany({
        where: { id: { in: [admin.id, user.id] } },
        data: { tokensValidAfter: later },
      });

      await api()
        .get('/api/users/me/dashboard')
        .set('Authorization', `Bearer ${appToken}`)
        .expect(401);
      await me(adminToken).expect(401);
    });
  });

  describe('Personas', () => {
    const asAdmin = (token: string) => ({
      get: (url: string) =>
        api().get(url).set('Authorization', `Bearer ${token}`),
    });

    const adminLog = (adminId: string) =>
      t.prisma.adminAuditLog.findMany({
        where: { adminId },
        orderBy: { createdAt: 'asc' },
      });

    async function people() {
      const base = await scenario();
      const token = await t.adminTokenFor(base.admin);
      const ana = await createUser(t.prisma, 'Ana', {
        email: 'ana@test.appuntao',
        phone: '3001234567',
        documentNumber: '1032876361',
      });
      // Su documento es el celular de Ana.
      const luis = await createUser(t.prisma, 'Luis', {
        email: 'luis@test.appuntao',
        phone: '3109998877',
        documentNumber: '3001234567',
      });
      return { ...base, token, ana, luis };
    }

    describe('GET /api/admin/users/search', () => {
      it.each([
        ['el correo en mayúsculas', ' ANA@Test.Appuntao ', ['EMAIL']],
        ['la cédula con puntos', '1.032.876.361', ['DOCUMENT']],
      ])('encuentra por %s', async (_label, q, matchedBy) => {
        const { token, ana, admin } = await people();

        const res = await asAdmin(token)
          .get(`/api/admin/users/search?q=${encodeURIComponent(q)}`)
          .expect(200);

        expect(body(res)).toEqual([
          expect.objectContaining({ id: ana.id, state: 'ACTIVE', matchedBy }),
        ]);
        const [entry] = await adminLog(admin.id);
        expect(entry).toMatchObject({
          action: AdminAction.USER_SEARCHED,
          targetUserId: ana.id,
        });
        expect(entry.meta).toEqual({ query: q.trim(), resultIds: [ana.id] });
      });

      it('un número que es celular de una y documento de otra devuelve a las dos', async () => {
        const { token, ana, luis } = await people();

        const res = await asAdmin(token)
          .get('/api/admin/users/search?q=300%20123%204567')
          .expect(200);

        const found = (res.body as Body[]).map((p): unknown[] => [
          p.id,
          p.matchedBy,
        ]);
        expect(found).toEqual(
          expect.arrayContaining([
            [ana.id, ['PHONE']],
            [luis.id, ['DOCUMENT']],
          ]),
        );
        expect(found).toHaveLength(2);
      });

      it('busca por id y no encuentra por coincidencia parcial', async () => {
        const { token, ana } = await people();

        const byId = await asAdmin(token)
          .get(`/api/admin/users/search?q=${ana.id}`)
          .expect(200);
        expect((byId.body as Body[]).map((p) => p.id as string)).toEqual([
          ana.id,
        ]);
        expect((byId.body as Body[])[0].matchedBy).toEqual(['ID']);

        const partial = await asAdmin(token)
          .get('/api/admin/users/search?q=ana@test')
          .expect(200);
        expect(body(partial)).toEqual([]);
      });

      it('exige sesión del backoffice y una búsqueda de al menos 3 caracteres', async () => {
        const { token, ana } = await people();
        await api()
          .get('/api/admin/users/search?q=ana@test.appuntao')
          .set('Authorization', `Bearer ${await t.tokenFor(ana)}`)
          .expect(401);
        await asAdmin(token).get('/api/admin/users/search?q=ab').expect(400);
      });
    });

    describe('GET /api/admin/users/:id', () => {
      it('trae datos, estado, negocios, sesiones y aceptaciones, sin la contraseña, y queda registrado', async () => {
        const { token, admin, ana, luis } = await people();
        const own = await createBusiness(t.prisma, ana.id, 'Tienda Ana');
        await createDebtor(t.prisma, own.id, 'Cliente 1');
        const other = await createBusiness(t.prisma, luis.id, 'Panadería Luis');
        await addMember(t.prisma, other.id, ana.id, BusinessUserRole.CASHIER);
        const store = await createBusiness(t.prisma, luis.id, 'Droguería');
        await createDebtor(t.prisma, store.id, 'Ana', { userId: ana.id });
        await t.prisma.refreshToken.create({
          data: {
            userId: ana.id,
            familyId: 'fam-1',
            tokenHash: 'hash-1',
            deviceId: 'device-1',
            deviceName: 'Moto G',
            expiresAt: new Date(Date.now() + 86_400_000),
          },
        });
        await t.prisma.authLog.create({
          data: {
            userId: ana.id,
            event: AuthLogEvent.LOGIN_SUCCESS,
            ipAddress: '10.0.0.1',
            deviceName: 'Moto G',
          },
        });

        const res = await asAdmin(token)
          .get(`/api/admin/users/${ana.id}`)
          .expect(200);
        const data = body(res);

        expect(data.user).toMatchObject({
          id: ana.id,
          email: 'ana@test.appuntao',
          phone: '3001234567',
        });
        expect(JSON.stringify(data)).not.toContain('password');
        expect(data.state).toMatchObject({ code: 'ACTIVE' });
        expect(data.lastLogin).toMatchObject({ ipAddress: '10.0.0.1' });
        expect((data.businesses as Body).owned).toEqual([
          expect.objectContaining({
            name: 'Tienda Ana',
            members: 1,
            clients: 1,
          }),
        ]);
        expect((data.businesses as Body).member).toEqual([
          expect.objectContaining({ name: 'Panadería Luis', role: 'CASHIER' }),
        ]);
        expect((data.businesses as Body).client).toEqual([
          expect.objectContaining({ businessName: 'Droguería' }),
        ]);
        expect(data.sessions).toEqual([
          expect.objectContaining({ channel: 'APP', deviceName: 'Moto G' }),
        ]);
        expect(await adminLog(admin.id)).toEqual([
          expect.objectContaining({
            action: AdminAction.USER_VIEWED,
            targetUserId: ana.id,
          }),
        ]);
      });

      it.each([
        [
          'DISABLED',
          {
            inactivatedAt: new Date(),
            inactivatedBy: InactivationSource.ADMIN,
          },
        ],
        [
          'DELETION_PENDING',
          {
            inactivatedAt: new Date(),
            inactivatedBy: InactivationSource.SELF,
            deletionScheduledAt: new Date(Date.now() + 86_400_000),
          },
        ],
        [
          'ANONYMIZED',
          {
            inactivatedAt: new Date(),
            inactivatedBy: InactivationSource.SELF,
            anonymizedAt: new Date(),
          },
        ],
      ])('muestra el estado %s', async (code, data) => {
        const { token, ana } = await people();
        await t.prisma.user.update({ where: { id: ana.id }, data });

        const res = await asAdmin(token)
          .get(`/api/admin/users/${ana.id}`)
          .expect(200);

        expect((body(res).state as Body).code).toBe(code);
      });

      it('404 si no existe y 400 si el id no es un UUID', async () => {
        const { token } = await people();
        await asAdmin(token)
          .get('/api/admin/users/6f1c2d3e-4b5a-4c6d-8e7f-001122334455')
          .expect(404);
        await asAdmin(token).get('/api/admin/users/no-es-un-id').expect(400);
      });

      it('si no se puede registrar la consulta, no devuelve los datos', async () => {
        const { token, ana } = await people();
        const spy = jest
          .spyOn(t.prisma.adminAuditLog, 'create')
          .mockRejectedValueOnce(new Error('sin base'));

        await asAdmin(token).get(`/api/admin/users/${ana.id}`).expect(500);
        spy.mockRestore();
      });
    });

    describe('GET /api/admin/users/:id/auth-events', () => {
      it('pagina del más reciente al más viejo, filtra por evento y registra solo la primera página', async () => {
        const { token, admin, ana } = await people();
        for (let i = 0; i < 3; i++) {
          await t.prisma.authLog.create({
            data: {
              userId: ana.id,
              event: AuthLogEvent.LOGIN_FAILED,
              createdAt: new Date(Date.now() - (3 - i) * 60_000),
            },
          });
        }
        await t.prisma.authLog.create({
          data: { userId: ana.id, event: AuthLogEvent.LOGIN_SUCCESS },
        });

        const first = await asAdmin(token)
          .get(`/api/admin/users/${ana.id}/auth-events?limit=2`)
          .expect(200);
        expect(body(first).meta).toMatchObject({ total: 4, totalPages: 2 });
        expect((body(first).data as Body[])[0].event).toBe('LOGIN_SUCCESS');

        await asAdmin(token)
          .get(`/api/admin/users/${ana.id}/auth-events?limit=2&page=2`)
          .expect(200);

        const failed = await asAdmin(token)
          .get(
            `/api/admin/users/${ana.id}/auth-events?event=${AuthLogEvent.LOGIN_FAILED}`,
          )
          .expect(200);
        expect((body(failed).meta as Body).total).toBe(3);

        const actions = (await adminLog(admin.id)).map((e) => e.action);
        expect(actions).toEqual([
          AdminAction.USER_AUTH_EVENTS_VIEWED,
          AdminAction.USER_AUTH_EVENTS_VIEWED,
        ]);
      });
    });

    describe('GET /api/admin/users/:id/admin-log', () => {
      it('muestra lo que los ADMIN hicieron o consultaron sobre la persona', async () => {
        const { token, admin, ana } = await people();
        await asAdmin(token).get(`/api/admin/users/${ana.id}`).expect(200);

        const res = await asAdmin(token)
          .get(`/api/admin/users/${ana.id}/admin-log`)
          .expect(200);

        expect(body(res).data).toEqual([
          expect.objectContaining({
            action: AdminAction.USER_VIEWED,
            adminId: admin.id,
          }),
        ]);
      });
    });
  });

  describe('AdminAuditLog es de solo inserción', () => {
    it('la base rechaza UPDATE y DELETE', async () => {
      const { admin } = await scenario();
      const entry = await t.prisma.adminAuditLog.create({
        data: { adminId: admin.id, action: AdminAction.USER_VIEWED },
      });

      await expect(
        t.prisma.adminAuditLog.update({
          where: { id: entry.id },
          data: { reason: 'otro' },
        }),
      ).rejects.toThrow(/solo inserción/);
      await expect(
        t.prisma.adminAuditLog.delete({ where: { id: entry.id } }),
      ).rejects.toThrow(/solo inserción/);
      expect(await t.prisma.adminAuditLog.count()).toBe(1);
    });
  });

  describe('Acciones sobre personas', () => {
    const REASON = 'La persona lo pidió por correo a soporte';

    async function actions() {
      const base = await scenario();
      const token = await t.adminTokenFor(base.admin);
      const as = {
        post: (url: string, payload: object) =>
          api().post(url).set('Authorization', `Bearer ${token}`).send(payload),
        patch: (url: string, payload: object) =>
          api()
            .patch(url)
            .set('Authorization', `Bearer ${token}`)
            .send(payload),
        get: (url: string) =>
          api().get(url).set('Authorization', `Bearer ${token}`),
      };
      const audit = () =>
        t.prisma.adminAuditLog.findMany({
          where: { adminId: base.admin.id },
          orderBy: { createdAt: 'asc' },
        });
      return { ...base, token, as, audit };
    }

    const appSession = (userId: string) =>
      t.prisma.refreshToken.create({
        data: {
          userId,
          familyId: `fam-${userId}`,
          tokenHash: `hash-${userId}`,
          deviceId: 'device-1',
          expiresAt: new Date(Date.now() + 86_400_000),
        },
      });

    const deletionRequest = (
      userId: string,
      extra: Record<string, unknown> = {},
    ) =>
      t.prisma.dataRequest.create({
        data: {
          type: 'DELETION',
          status: 'OPEN',
          channel: 'EMAIL',
          userId,
          verifiedAt: new Date(),
          identityVerification: 'Respondió desde el correo de la cuenta',
          ...extra,
        },
      });

    describe('PATCH /api/admin/users/:id/contact', () => {
      it('corrige el correo: queda sin verificar, avisa al anterior y al nuevo y registra el antes y el después', async () => {
        const { as, user, audit } = await actions();

        const res = await as
          .patch(`/api/admin/users/${user.id}/contact`, {
            email: ' Rosa.Nueva@Test.Appuntao ',
            reason: REASON,
          })
          .expect(200);

        expect(body(res).changed).toEqual({
          email: { from: 'rosa@test.appuntao', to: 'rosa.nueva@test.appuntao' },
        });
        const saved = await t.prisma.user.findUniqueOrThrow({
          where: { id: user.id },
        });
        expect(saved.email).toBe('rosa.nueva@test.appuntao');
        expect(saved.emailVerifiedAt).toBeNull();
        const notices = t.emails.filter(
          (e) => e.method === 'sendEmailChangedBySupportNotice',
        );
        expect(notices.map((e) => e.args[0]).sort()).toEqual([
          'rosa.nueva@test.appuntao',
          'rosa@test.appuntao',
        ]);
        const [entry] = await audit();
        expect(entry).toMatchObject({
          action: AdminAction.USER_CONTACT_UPDATED,
          targetUserId: user.id,
          reason: REASON,
        });
        expect(entry.meta).toEqual({ changed: body(res).changed as Body });
      });

      it('corrige el documento normalizado y valida la pareja tipo-número', async () => {
        const { as, user } = await actions();

        await as
          .patch(`/api/admin/users/${user.id}/contact`, {
            documentNumber: '1.234.567',
            reason: REASON,
          })
          .expect(200);
        expect(
          (await t.prisma.user.findUniqueOrThrow({ where: { id: user.id } }))
            .documentNumber,
        ).toBe('1234567');

        await as
          .patch(`/api/admin/users/${user.id}/contact`, {
            documentType: 'NIT',
            reason: REASON,
          })
          .expect(400);
      });

      it.each([
        ['sin motivo', { phone: '3001112233' }],
        ['con un motivo muy corto', { phone: '3001112233', reason: 'corto' }],
        ['sin cambios', { email: 'rosa@test.appuntao', reason: REASON }],
        ['vaciando un campo', { phone: null, reason: REASON }],
        ['con un celular inválido', { phone: '12345', reason: REASON }],
      ])('responde 400 %s y no registra nada', async (_label, payload) => {
        const { as, user, audit } = await actions();
        await as
          .patch(`/api/admin/users/${user.id}/contact`, payload)
          .expect(400);
        expect(await audit()).toEqual([]);
      });

      it('un celular que ya es de otra cuenta responde 400 y no cambia nada', async () => {
        const { as, user, audit } = await actions();
        await createUser(t.prisma, 'Otra', { phone: '3007778899' });

        await as
          .patch(`/api/admin/users/${user.id}/contact`, {
            phone: '300 777 8899',
            reason: REASON,
          })
          .expect(400);
        expect(
          (await t.prisma.user.findUniqueOrThrow({ where: { id: user.id } }))
            .phone,
        ).toBeNull();
        expect(await audit()).toEqual([]);
      });

      it('no corrige una cuenta anonimizada', async () => {
        const { as, user } = await actions();
        await t.prisma.user.update({
          where: { id: user.id },
          data: { anonymizedAt: new Date(), inactivatedAt: new Date() },
        });
        await as
          .patch(`/api/admin/users/${user.id}/contact`, {
            phone: '3001112233',
            reason: REASON,
          })
          .expect(400);
      });

      it('rechaza una solicitud de datos de otra persona', async () => {
        const { as, user, admin } = await actions();
        const other = await createUser(t.prisma, 'Otra');
        const request = await deletionRequest(other.id);

        await as
          .patch(`/api/admin/users/${user.id}/contact`, {
            phone: '3001112233',
            reason: REASON,
            dataRequestId: request.id,
          })
          .expect(400);
        expect(admin).toBeDefined();
      });
    });

    describe('Ninguna acción sobre cuentas del equipo', () => {
      it('403 sobre otra cuenta ADMIN y sobre la propia', async () => {
        const { as, admin } = await actions();
        const otherAdmin = await createUser(t.prisma, 'Otro', {
          role: Role.ADMIN,
        });

        for (const id of [otherAdmin.id, admin.id]) {
          await as
            .post(`/api/admin/users/${id}/deactivate`, { reason: REASON })
            .expect(403);
          await as
            .post(`/api/admin/users/${id}/sessions/revoke`, { reason: REASON })
            .expect(403);
          await as
            .patch(`/api/admin/users/${id}/contact`, {
              phone: '3001112233',
              reason: REASON,
            })
            .expect(403);
        }
        // Sí puede ver la ficha.
        await as.get(`/api/admin/users/${otherAdmin.id}`).expect(200);
      });
    });

    describe('POST /api/admin/users/:id/sessions/revoke', () => {
      it('cierra las sesiones de la app, no las del backoffice, y el access token en uso deja de servir', async () => {
        const { as, user, audit } = await actions();
        await appSession(user.id);
        await t.prisma.refreshToken.create({
          data: {
            userId: user.id,
            familyId: 'fam-bo',
            tokenHash: 'hash-bo',
            audience: 'BACKOFFICE',
            expiresAt: new Date(Date.now() + 3_600_000),
          },
        });
        const appToken = await t.tokenFor(user);

        const res = await as
          .post(`/api/admin/users/${user.id}/sessions/revoke`, {
            reason: REASON,
          })
          .expect(200);

        expect(body(res).closed).toBe(1);
        expect(
          (
            await t.prisma.refreshToken.findMany({
              where: { userId: user.id },
            })
          ).map((r) => r.audience),
        ).toEqual(['BACKOFFICE']);
        await api()
          .get('/api/users/me/dashboard')
          .set('Authorization', `Bearer ${appToken}`)
          .expect(401);
        expect(await events(user.id)).toContain(
          `${AuthLogEvent.LOGOUT_ALL_DEVICES}:BY_ADMIN`,
        );
        expect((await audit()).map((e) => e.action)).toEqual([
          AdminAction.USER_SESSIONS_REVOKED,
        ]);
      });

      it('después de cerrarlas, un login nuevo sí sirve', async () => {
        const { as, user } = await actions();
        await as
          .post(`/api/admin/users/${user.id}/sessions/revoke`, {
            reason: REASON,
          })
          .expect(200);
        await new Promise((r) => setTimeout(r, 1100));

        const login = await api()
          .post('/api/auth/login')
          .send({
            identifier: 'rosa@test.appuntao',
            password: PASSWORD,
            deviceId: 'device-1234-abcd',
          })
          .expect(201);
        await api()
          .get('/api/users/me/dashboard')
          .set('Authorization', `Bearer ${body(login).accessToken as string}`)
          .expect(200);
      });
    });

    describe('Desactivar y reactivar', () => {
      it('desactiva (la persona ve ACCOUNT_DISABLED) y reactiva, con su motivo cada vez', async () => {
        const { as, user, audit } = await actions();
        await appSession(user.id);

        await as
          .post(`/api/admin/users/${user.id}/deactivate`, { reason: REASON })
          .expect(200);
        const off = await t.prisma.user.findUniqueOrThrow({
          where: { id: user.id },
        });
        expect(off.inactivatedBy).toBe(InactivationSource.ADMIN);
        expect(await t.prisma.refreshToken.count()).toBe(0);
        const blocked = await api()
          .post('/api/auth/login')
          .send({
            identifier: 'rosa@test.appuntao',
            password: PASSWORD,
            deviceId: 'device-1234-abcd',
          })
          .expect(403);
        expect(body(blocked).error).toBe('ACCOUNT_DISABLED');

        await as
          .post(`/api/admin/users/${user.id}/reactivate`, {
            reason: 'Se verificó que la cuenta es de ella',
          })
          .expect(200);
        const on = await t.prisma.user.findUniqueOrThrow({
          where: { id: user.id },
        });
        expect(on.inactivatedAt).toBeNull();
        expect((await audit()).map((e) => [e.action, e.reason])).toEqual([
          [AdminAction.USER_DEACTIVATED, REASON],
          [
            AdminAction.USER_REACTIVATED,
            'Se verificó que la cuenta es de ella',
          ],
        ]);
      });

      it('no reactiva una cuenta con eliminación pendiente, y no registra nada', async () => {
        const { as, user, audit } = await actions();
        await t.prisma.user.update({
          where: { id: user.id },
          data: {
            inactivatedAt: new Date(),
            inactivatedBy: InactivationSource.SELF,
            deletionRequestedAt: new Date(),
            deletionScheduledAt: new Date(Date.now() + 86_400_000),
          },
        });

        await as
          .post(`/api/admin/users/${user.id}/reactivate`, { reason: REASON })
          .expect(400);
        expect(await audit()).toEqual([]);
      });

      it('si no se puede registrar la acción, la cuenta no se desactiva', async () => {
        const { as, user } = await actions();
        const auditService = t.app.get(AdminAuditService);
        const spy = jest
          .spyOn(auditService, 'record')
          .mockRejectedValueOnce(new Error('sin registro'));

        await as
          .post(`/api/admin/users/${user.id}/deactivate`, { reason: REASON })
          .expect(500);
        spy.mockRestore();

        const saved = await t.prisma.user.findUniqueOrThrow({
          where: { id: user.id },
        });
        expect(saved.inactivatedAt).toBeNull();
      });
    });

    describe('POST /api/admin/users/:id/deletion', () => {
      it('sin una solicitud DELETION abierta y verificada responde 400', async () => {
        const { as, user } = await actions();
        const unverified = await deletionRequest(user.id, {
          verifiedAt: null,
        });
        const closed = await deletionRequest(user.id, { status: 'RESOLVED' });
        const access = await deletionRequest(user.id, { type: 'ACCESS' });

        for (const request of [unverified, closed, access]) {
          const res = await as
            .post(`/api/admin/users/${user.id}/deletion`, {
              reason: REASON,
              dataRequestId: request.id,
            })
            .expect(400);
          expect(body(res).error).toBe('DELETION_REQUEST_REQUIRED');
        }
        await as
          .post(`/api/admin/users/${user.id}/deletion`, { reason: REASON })
          .expect(400);
      });

      it('con la solicitud, programa la eliminación (la persona puede cancelarla) y la resuelve', async () => {
        const { as, user, admin, audit } = await actions();
        const request = await deletionRequest(user.id);
        await appSession(user.id);

        const res = await as
          .post(`/api/admin/users/${user.id}/deletion`, {
            reason: REASON,
            dataRequestId: request.id,
          })
          .expect(200);

        expect(body(res).deletionScheduledAt).toEqual(expect.any(String));
        const saved = await t.prisma.user.findUniqueOrThrow({
          where: { id: user.id },
        });
        expect(saved.inactivatedBy).toBe(InactivationSource.SELF);
        expect(saved.deletionScheduledAt).not.toBeNull();
        expect(await t.prisma.refreshToken.count()).toBe(0);
        const resolved = await t.prisma.dataRequest.findUniqueOrThrow({
          where: { id: request.id },
        });
        expect(resolved).toMatchObject({
          status: 'RESOLVED',
          assignedToId: admin.id,
        });
        expect(await events(user.id)).toContain(
          `${AuthLogEvent.ACCOUNT_DELETION_REQUESTED}:BY_ADMIN`,
        );
        expect(await audit()).toEqual([
          expect.objectContaining({
            action: AdminAction.USER_DELETION_SCHEDULED,
            dataRequestId: request.id,
          }),
        ]);

        // Puede cancelarla iniciando sesión con reactivate.
        await api()
          .post('/api/auth/login')
          .send({
            identifier: 'rosa@test.appuntao',
            password: PASSWORD,
            deviceId: 'device-1234-abcd',
            reactivate: true,
          })
          .expect(201);
      });

      it('si es dueña de negocios activos exige confirmar el cierre', async () => {
        const { as, user } = await actions();
        await createBusiness(t.prisma, user.id, 'Tienda Rosa');
        const request = await deletionRequest(user.id);

        const preview = await as
          .get(`/api/admin/users/${user.id}/deletion-preview`)
          .expect(200);
        expect(body(preview).ownedBusinesses).toHaveLength(1);

        const res = await as
          .post(`/api/admin/users/${user.id}/deletion`, {
            reason: REASON,
            dataRequestId: request.id,
          })
          .expect(400);
        expect(body(res).error).toBe('BUSINESS_CLOSURE_ACK_REQUIRED');
        expect(
          (
            await t.prisma.dataRequest.findUniqueOrThrow({
              where: { id: request.id },
            })
          ).status,
        ).toBe('OPEN');

        await as
          .post(`/api/admin/users/${user.id}/deletion`, {
            reason: REASON,
            dataRequestId: request.id,
            acknowledgeBusinessClosure: true,
          })
          .expect(200);
      });
    });
  });
});
