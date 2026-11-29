import { AuthLogEvent, InactivationSource, Role } from '@prisma/client';
import request, { Response } from 'supertest';
import { createUser } from './db/factories';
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
});
