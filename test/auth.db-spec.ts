import { AuthLogEvent, InactivationSource } from '@prisma/client';
import request, { Response } from 'supertest';
import { createUser } from './db/factories';
import { asMember, createTestApp, resetDatabase, TestApp } from './db/test-app';

/**
 * Auth por HTTP contra la base de pruebas (`appuntao_test`): login con
 * cualquier dato, estado de la cuenta, límite de intentos, refresh con
 * rotación y reutilización, logout, y recuperar la contraseña con el código
 * que llega al correo. Ver docs/pruebas.md.
 */

type Body = Record<string, any>;
const body = (res: Response) => res.body as Body;
const PASSWORD = 'clave-segura-1';
const DEVICE = 'device-1234-abcd';

describe('Auth (base real)', () => {
  let t: TestApp;

  beforeAll(async () => {
    t = await createTestApp();
  });

  afterAll(async () => {
    await t.close();
  });

  const api = () => request(t.app.getHttpServer());

  async function scenario() {
    await resetDatabase(t.prisma);
    t.resetLimits();
    t.emails.length = 0;
    const user = await createUser(t.prisma, 'Rosa', {
      password: PASSWORD,
      email: 'rosa@test.appuntao',
      phone: '3001112233',
      documentNumber: '1032876361',
    });
    return { user };
  }

  const login = (identifier: string, password = PASSWORD, extra: object = {}) =>
    api()
      .post('/api/auth/login')
      .send({ identifier, password, deviceId: DEVICE, ...extra });

  const refresh = (token: string, deviceId?: string) => {
    const req = api().post('/api/auth/refresh').set('x-refresh-token', token);
    return deviceId ? req.set('x-device-id', deviceId) : req;
  };

  const events = async (userId: string) =>
    (
      await t.prisma.authLog.findMany({
        where: { userId },
        orderBy: { createdAt: 'asc' },
        select: { event: true, reason: true },
      })
    ).map((e) => (e.reason ? `${e.event}:${e.reason}` : e.event));

  /** El código que se habría enviado al correo (`forgot` lo envía después de responder). */
  const resetCode = async () => {
    for (let i = 0; i < 50; i++) {
      const email = t.emails.find((e) => e.method === 'sendPasswordResetCode');
      if (email) return email.args[1] as string;
      await new Promise((r) => setTimeout(r, 20));
    }
    throw new Error('No llegó el código');
  };

  const forgot = (email: string) =>
    api().post('/api/auth/password/forgot').send({ email });

  describe('POST /api/auth/login', () => {
    it.each([
      ['el correo en mayúsculas', ' ROSA@test.appuntao '],
      ['el celular con indicativo y espacios', '+57 300 111 2233'],
      ['la cédula con puntos', '1.032.876.361'],
    ])('entra con %s y recibe tokens', async (_label, identifier) => {
      const s = await scenario();

      const res = await login(identifier).expect(201);

      expect(body(res)).toMatchObject({
        user: { id: s.user.id },
        accessToken: expect.any(String) as unknown,
        refreshToken: expect.stringMatching(
          new RegExp(`^${s.user.id}\\.`),
        ) as unknown,
        pendingLegalDocuments: [],
      });
      expect(body(res).user).not.toHaveProperty('password');
      // El access token sirve en una ruta protegida.
      await asMember(t.app, body(res).accessToken as string, '')
        .get('/api/business')
        .expect(200);
      expect(await events(s.user.id)).toEqual(['LOGIN_SUCCESS']);
    });

    it('contraseña equivocada y cuenta inexistente responden lo mismo', async () => {
      const s = await scenario();

      const wrong = await login('rosa@test.appuntao', 'otra-clave-1').expect(
        401,
      );
      const missing = await login('nadie@test.appuntao').expect(401);

      expect(body(wrong).message).toBe('Credenciales inválidas');
      expect(body(missing).message).toBe('Credenciales inválidas');
      expect(await events(s.user.id)).toEqual([
        'LOGIN_FAILED:INVALID_CREDENTIALS',
      ]);
    });

    it('un dato de dos cuentas con la misma contraseña responde 401 sin entrar a ninguna', async () => {
      const s = await scenario();
      // El celular de Rosa es el documento de otra persona.
      await createUser(t.prisma, 'Otra', {
        password: PASSWORD,
        documentNumber: '3001112233',
      });

      const res = await login('3001112233').expect(401);
      expect(body(res).message).toContain('corresponde a más de una cuenta');

      // Con otra contraseña, el mismo dato entra a la única que coincide.
      await t.prisma.user.update({
        where: { id: s.user.id },
        data: { password: null },
      });
      await login('3001112233').expect(201);
    });

    it.each([
      ['sin deviceId', { identifier: 'x', password: 'y' }],
      [
        'deviceId muy corto',
        { identifier: 'x', password: 'y', deviceId: 'abc' },
      ],
      ['sin contraseña', { identifier: 'x', deviceId: DEVICE }],
      [
        'otros campos',
        { identifier: 'x', password: 'y', deviceId: DEVICE, role: 'ADMIN' },
      ],
    ])('400 con %s', async (_label, data) => {
      await scenario();
      await api().post('/api/auth/login').send(data).expect(400);
    });

    it('cuenta desactivada por ella misma: 403 y con reactivate entra', async () => {
      const s = await scenario();
      await t.prisma.user.update({
        where: { id: s.user.id },
        data: {
          inactivatedAt: new Date(),
          inactivatedBy: InactivationSource.SELF,
        },
      });

      const blocked = await login('rosa@test.appuntao').expect(403);
      expect(body(blocked).error).toBe('ACCOUNT_DEACTIVATED');

      await login('rosa@test.appuntao', PASSWORD, { reactivate: true }).expect(
        201,
      );
      expect(
        (await t.prisma.user.findUniqueOrThrow({ where: { id: s.user.id } }))
          .inactivatedAt,
      ).toBeNull();
      expect(await events(s.user.id)).toEqual([
        'LOGIN_FAILED:ACCOUNT_DEACTIVATED',
        'ACCOUNT_REACTIVATED',
        'LOGIN_SUCCESS',
      ]);
    });

    it('con la eliminación pendiente: 403 con la fecha, y reactivate la cancela', async () => {
      const s = await scenario();
      const scheduled = new Date(Date.now() + 15 * 24 * 60 * 60 * 1000);
      await t.prisma.user.update({
        where: { id: s.user.id },
        data: {
          inactivatedAt: new Date(),
          inactivatedBy: InactivationSource.SELF,
          deletionRequestedAt: new Date(),
          deletionScheduledAt: scheduled,
        },
      });

      const blocked = await login('rosa@test.appuntao').expect(403);
      expect(body(blocked)).toMatchObject({
        error: 'ACCOUNT_DELETION_PENDING',
        deletionScheduledAt: scheduled.toISOString(),
      });

      await login('rosa@test.appuntao', PASSWORD, { reactivate: true }).expect(
        201,
      );
      const user = await t.prisma.user.findUniqueOrThrow({
        where: { id: s.user.id },
      });
      expect(user).toMatchObject({
        inactivatedAt: null,
        deletionScheduledAt: null,
      });
    });

    it('desactivada por un administrador: 403 aunque pida reactivar', async () => {
      const s = await scenario();
      await t.prisma.user.update({
        where: { id: s.user.id },
        data: {
          inactivatedAt: new Date(),
          inactivatedBy: InactivationSource.ADMIN,
        },
      });

      const res = await login('rosa@test.appuntao', PASSWORD, {
        reactivate: true,
      }).expect(403);
      expect(body(res).error).toBe('ACCOUNT_DISABLED');
    });

    it('el estado de la cuenta solo se dice con la contraseña correcta', async () => {
      const s = await scenario();
      await t.prisma.user.update({
        where: { id: s.user.id },
        data: {
          inactivatedAt: new Date(),
          inactivatedBy: InactivationSource.ADMIN,
        },
      });

      const res = await login('rosa@test.appuntao', 'otra-clave-1').expect(401);
      expect(body(res).message).toBe('Credenciales inválidas');
    });

    it('una cuenta anonimizada no entra', async () => {
      const s = await scenario();
      await t.prisma.user.update({
        where: { id: s.user.id },
        data: { anonymizedAt: new Date() },
      });

      await login('rosa@test.appuntao').expect(401);
    });

    it('5 intentos por minuto por dato, escrito como se escriba; el sexto responde 429 y se registra una vez', async () => {
      await scenario();
      const ways = ['3001112233', '+57 300 111 2233', '300-111-2233'];

      const statuses: number[] = [];
      for (let i = 0; i < 7; i++) {
        statuses.push((await login(ways[i % 3], 'otra-clave-1')).status);
      }

      expect(statuses).toEqual([401, 401, 401, 401, 401, 429, 429]);
      expect(
        await t.prisma.authLog.count({
          where: { event: AuthLogEvent.LOGIN_BLOCKED },
        }),
      ).toBe(1);
      // Otro dato tiene su propio contador.
      await login('rosa@test.appuntao').expect(201);
    });

    it('iniciar sesión otra vez en el mismo dispositivo reemplaza la sesión anterior', async () => {
      const s = await scenario();
      const first = body(await login('rosa@test.appuntao').expect(201));
      await login('rosa@test.appuntao').expect(201);

      await refresh(first.refreshToken as string).expect(401);
      expect(
        await t.prisma.refreshToken.count({ where: { userId: s.user.id } }),
      ).toBe(1);
    });
  });

  describe('access token', () => {
    it('una cuenta desactivada ya no entra con su token', async () => {
      const s = await scenario();
      const { accessToken } = body(
        await login('rosa@test.appuntao').expect(201),
      );
      await t.prisma.user.update({
        where: { id: s.user.id },
        data: {
          inactivatedAt: new Date(),
          inactivatedBy: InactivationSource.SELF,
        },
      });

      await asMember(t.app, accessToken as string, '')
        .get('/api/business')
        .expect(401);
    });

    it('sin token, con uno inventado o firmado con otra clave responde 401', async () => {
      await scenario();
      await api().get('/api/business').expect(401);
      await asMember(t.app, 'no-es-un-token', '')
        .get('/api/business')
        .expect(401);
      const forged =
        'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJ4Iiwicm9sZSI6IkFETUlOIn0.firma-falsa';
      await asMember(t.app, forged, '').get('/api/business').expect(401);
    });
  });

  describe('POST /api/auth/refresh', () => {
    it('rota: el nuevo sirve y el usado deja de servir', async () => {
      await scenario();
      const first = body(await login('rosa@test.appuntao').expect(201));

      const second = body(
        await refresh(first.refreshToken as string, DEVICE).expect(201),
      );
      expect(second.refreshToken).not.toBe(first.refreshToken);
      await asMember(t.app, second.accessToken as string, '')
        .get('/api/business')
        .expect(200);

      const reused = await refresh(first.refreshToken as string).expect(401);
      expect(body(reused).message).toBe('Refresh token ya utilizado');
      await refresh(second.refreshToken as string).expect(201);
    });

    it('reutilizar uno rotado hace más de 30 segundos cierra la sesión entera', async () => {
      const s = await scenario();
      const first = body(await login('rosa@test.appuntao').expect(201));
      const second = body(
        await refresh(first.refreshToken as string).expect(201),
      );
      await t.prisma.refreshToken.updateMany({
        where: { userId: s.user.id, rotatedAt: { not: null } },
        data: { rotatedAt: new Date(Date.now() - 60_000) },
      });

      const res = await refresh(first.refreshToken as string).expect(401);

      expect(body(res).message).toBe(
        'La sesión se cerró por seguridad. Inicia sesión de nuevo.',
      );
      await refresh(second.refreshToken as string).expect(401);
      expect(await events(s.user.id)).toContain('REFRESH_TOKEN_REUSED');
    });

    it('dos refresh a la vez con el mismo token: uno rota y el otro no cierra la sesión', async () => {
      await scenario();
      const first = body(await login('rosa@test.appuntao').expect(201));

      const results = await Promise.all(
        [1, 2, 3].map(() => refresh(first.refreshToken as string)),
      );

      const ok = results.filter((r) => r.status === 201);
      expect(ok).toHaveLength(1);
      await refresh(body(ok[0]).refreshToken as string).expect(201);
    });

    it.each([
      [
        'de otro dispositivo',
        (token: string) => refresh(token, 'otro-dispositivo'),
      ],
      [
        'con el usuario cambiado',
        (token: string) => refresh(`otro-id.${token.split('.')[1]}`),
      ],
      ['sin punto', () => refresh('sin-punto')],
    ])('401 %s', async (_label, call) => {
      await scenario();
      const { refreshToken } = body(
        await login('rosa@test.appuntao').expect(201),
      );
      await call(refreshToken as string).expect(401);
    });

    it('vencido o de una cuenta desactivada responde 401; sin token 400', async () => {
      const s = await scenario();
      const { refreshToken } = body(
        await login('rosa@test.appuntao').expect(201),
      );

      await t.prisma.user.update({
        where: { id: s.user.id },
        data: {
          inactivatedAt: new Date(),
          inactivatedBy: InactivationSource.SELF,
        },
      });
      await refresh(refreshToken as string).expect(401);

      await t.prisma.user.update({
        where: { id: s.user.id },
        data: { inactivatedAt: null, inactivatedBy: null },
      });
      await t.prisma.refreshToken.updateMany({
        where: { userId: s.user.id },
        data: { expiresAt: new Date(Date.now() - 1000) },
      });
      await refresh(refreshToken as string).expect(401);

      await api().post('/api/auth/refresh').expect(400);
    });
  });

  describe('POST /api/auth/logout', () => {
    it('cierra solo esta sesión; repetirlo no falla', async () => {
      const s = await scenario();
      const phone = body(await login('rosa@test.appuntao').expect(201));
      const web = body(
        await login('rosa@test.appuntao', PASSWORD, {
          deviceId: 'navegador-5678-efgh',
        }).expect(201),
      );

      const logout = () =>
        api()
          .post('/api/auth/logout')
          .set('x-refresh-token', phone.refreshToken as string);
      await logout().expect(201);
      await logout().expect(201);

      await refresh(phone.refreshToken as string).expect(401);
      await refresh(web.refreshToken as string).expect(201);
      expect(await events(s.user.id)).toContain('LOGOUT');
    });

    it('allDevices cierra todas; con un token que no sirve responde 401', async () => {
      const s = await scenario();
      const phone = body(await login('rosa@test.appuntao').expect(201));
      const web = body(
        await login('rosa@test.appuntao', PASSWORD, {
          deviceId: 'navegador-5678-efgh',
        }).expect(201),
      );

      await api()
        .post('/api/auth/logout')
        .set('x-refresh-token', phone.refreshToken as string)
        .send({ allDevices: true })
        .expect(201);

      await refresh(web.refreshToken as string).expect(401);
      expect(
        await t.prisma.refreshToken.count({ where: { userId: s.user.id } }),
      ).toBe(0);
      await api()
        .post('/api/auth/logout')
        .set('x-refresh-token', phone.refreshToken as string)
        .send({ allDevices: true })
        .expect(401);
    });

    it('sin token responde 400', async () => {
      await scenario();
      await api().post('/api/auth/logout').expect(400);
    });
  });

  describe('recuperar la contraseña', () => {
    it('forgot → verify → reset: cambia la contraseña, cierra las sesiones, avisa y verifica el correo', async () => {
      const s = await scenario();
      await t.prisma.user.update({
        where: { id: s.user.id },
        data: { emailVerifiedAt: null },
      });
      const { refreshToken } = body(
        await login('rosa@test.appuntao').expect(201),
      );

      await forgot('ROSA@test.appuntao').expect(200);
      const code = await resetCode();
      expect(code).toMatch(/^\d{6}$/);

      await api()
        .post('/api/auth/password/verify-code')
        .send({
          email: 'rosa@test.appuntao',
          code: `${code.slice(0, 3)} ${code.slice(3)}`,
        })
        .expect(200, { valid: true });
      await api()
        .post('/api/auth/password/reset')
        .send({
          email: 'rosa@test.appuntao',
          code,
          newPassword: 'nueva-clave-2',
        })
        .expect(200);

      await login('rosa@test.appuntao').expect(401);
      await login('rosa@test.appuntao', 'nueva-clave-2').expect(201);
      await refresh(refreshToken as string).expect(401);
      const user = await t.prisma.user.findUniqueOrThrow({
        where: { id: s.user.id },
      });
      expect(user.emailVerifiedAt).not.toBeNull();
      await new Promise((r) => setTimeout(r, 50));
      expect(t.emails.map((e) => e.method)).toEqual([
        'sendPasswordResetCode',
        'sendPasswordChangedNotice',
      ]);
    });

    it('el código no sirve dos veces', async () => {
      await scenario();
      await forgot('rosa@test.appuntao').expect(200);
      const code = await resetCode();
      const reset = (newPassword: string) =>
        api()
          .post('/api/auth/password/reset')
          .send({ email: 'rosa@test.appuntao', code, newPassword });

      await reset('nueva-clave-2').expect(200);
      await reset('nueva-clave-3').expect(400);
      await login('rosa@test.appuntao', 'nueva-clave-2').expect(201);
    });

    it('dos cambios a la vez con el mismo código: solo uno pasa', async () => {
      await scenario();
      await forgot('rosa@test.appuntao').expect(200);
      const code = await resetCode();

      const results = await Promise.all(
        ['nueva-clave-2', 'nueva-clave-3'].map((newPassword) =>
          api()
            .post('/api/auth/password/reset')
            .send({ email: 'rosa@test.appuntao', code, newPassword }),
        ),
      );

      expect(results.map((r) => r.status).sort()).toEqual([200, 400]);
    });

    it('un correo sin cuenta responde igual y no envía nada', async () => {
      await scenario();

      const res = await forgot('nadie@test.appuntao').expect(200);

      expect(body(res).message).toBe(
        'Si el correo está registrado, te enviamos un código para cambiar tu contraseña.',
      );
      await new Promise((r) => setTimeout(r, 200));
      expect(t.emails).toEqual([]);
    });

    it('5 códigos equivocados anulan el código, aunque después llegue el correcto', async () => {
      await scenario();
      await forgot('rosa@test.appuntao').expect(200);
      const code = await resetCode();
      const wrong = code === '000000' ? '111111' : '000000';
      const verify = (c: string) =>
        api()
          .post('/api/auth/password/verify-code')
          .send({ email: 'rosa@test.appuntao', code: c });

      for (let i = 0; i < 5; i++) await verify(wrong).expect(400);
      await verify(code).expect(400);
    });

    it('pedir otro código anula el anterior', async () => {
      const s = await scenario();
      await forgot('rosa@test.appuntao').expect(200);
      const first = await resetCode();
      // Pasó el minuto de espera entre códigos.
      await t.prisma.passwordReset.updateMany({
        where: { userId: s.user.id },
        data: { createdAt: new Date(Date.now() - 2 * 60_000) },
      });
      t.emails.length = 0;
      await forgot('rosa@test.appuntao').expect(200);
      const second = await resetCode();

      const verify = (code: string) =>
        api()
          .post('/api/auth/password/verify-code')
          .send({ email: 'rosa@test.appuntao', code });
      if (first !== second) await verify(first).expect(400);
      await verify(second).expect(200);
    });

    it('una cuenta desactivada por un administrador no recibe código', async () => {
      const s = await scenario();
      await t.prisma.user.update({
        where: { id: s.user.id },
        data: {
          inactivatedAt: new Date(),
          inactivatedBy: InactivationSource.ADMIN,
        },
      });

      await forgot('rosa@test.appuntao').expect(200);

      await new Promise((r) => setTimeout(r, 200));
      expect(t.emails).toEqual([]);
    });

    it.each([
      ['una contraseña débil', { code: '123456', newPassword: 'corta' }],
      [
        'un código de 5 dígitos',
        { code: '12345', newPassword: 'nueva-clave-2' },
      ],
    ])('400 con %s', async (_label, data) => {
      await scenario();
      await api()
        .post('/api/auth/password/reset')
        .send({ email: 'rosa@test.appuntao', ...data })
        .expect(400);
    });
  });
});
