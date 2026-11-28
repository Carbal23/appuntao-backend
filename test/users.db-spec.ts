import { BusinessUserRole, Role } from '@prisma/client';
import request, { Response } from 'supertest';
import {
  addMember,
  createBusiness,
  createDebtor,
  createLegalDocument,
  createUser,
} from './db/factories';
import { asMember, createTestApp, resetDatabase, TestApp } from './db/test-app';

/**
 * Users por HTTP contra la base de pruebas (`appuntao_test`): registro con
 * los documentos legales, ver y editar (qué campos solo cambia un ADMIN),
 * cambiar la contraseña y el dashboard. Desactivar y eliminar la cuenta están
 * en account-lifecycle. Ver docs/pruebas.md.
 */

type Body = Record<string, any>;
const body = (res: Response) => res.body as Body;
const PASSWORD = 'clave-segura-1';

describe('Users (base real)', () => {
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
    const terms = await createLegalDocument(t.prisma, { code: 'TERMINOS' });
    const privacy = await createLegalDocument(t.prisma, { code: 'PRIVACIDAD' });
    const user = await createUser(t.prisma, 'Rosa', {
      password: PASSWORD,
      email: 'rosa@test.appuntao',
      phone: '3001112233',
      documentNumber: '1032876',
    });
    const other = await createUser(t.prisma, 'Pedro', {
      email: 'pedro@test.appuntao',
      phone: '3109998877',
    });
    const adminUser = await createUser(t.prisma, 'Soporte', {
      role: Role.ADMIN,
    });

    const as = async (u: { id: string }) =>
      asMember(t.app, await t.tokenFor(u), '');

    return {
      docs: [terms!.id, privacy!.id],
      user,
      other,
      adminUser,
      asUser: await as(user),
      asOther: await as(other),
      asAdmin: await as(adminUser),
    };
  }

  const registration = (docs: string[], extra: object = {}) => ({
    firstName: ' Ana María ',
    lastName: "O'Neil",
    documentType: 'CC',
    documentNumber: '79.111.222',
    email: ' Ana@Test.Appuntao ',
    phone: '+57 315 444 5566',
    password: 'Clave2026',
    acceptedLegalDocumentIds: docs,
    ...extra,
  });
  const register = (data: object) => api().post('/api/users').send(data);

  describe('POST /api/users (registro)', () => {
    it('registra normalizando los datos, guarda las aceptaciones y no devuelve la contraseña', async () => {
      const s = await scenario();

      const res = await register(registration(s.docs)).expect(201);

      expect(body(res)).toMatchObject({
        firstName: 'Ana María',
        email: 'ana@test.appuntao',
        phone: '3154445566',
        documentNumber: '79111222',
        role: Role.USER,
        emailVerificationRequired: false,
      });
      expect(body(res)).not.toHaveProperty('password');
      const id = body(res).id as string;
      expect(await t.prisma.userConsent.count({ where: { userId: id } })).toBe(
        2,
      );
      await api()
        .post('/api/auth/login')
        .send({
          identifier: '3154445566',
          password: 'Clave2026',
          deviceId: 'device-1234',
        })
        .expect(201);
    });

    it('sin aceptar todos los documentos obligatorios responde 400 y no crea la cuenta', async () => {
      const s = await scenario();

      await register(registration([s.docs[0]])).expect(400);
      await register(registration([])).expect(400);

      expect(
        await t.prisma.user.count({ where: { email: 'ana@test.appuntao' } }),
      ).toBe(0);
    });

    it.each([
      [
        'correo',
        { email: 'ROSA@test.appuntao' },
        'El correo electrónico ya está registrado.',
      ],
      [
        'celular',
        { phone: '300 111 2233' },
        'El número de teléfono ya está registrado.',
      ],
      [
        'documento',
        { documentNumber: '1.032.876' },
        'El número de documento ya está registrado.',
      ],
    ])(
      'un %s ya registrado responde 400 y lo dice',
      async (_label, extra, message) => {
        const s = await scenario();

        const res = await register(registration(s.docs, extra)).expect(400);

        expect(body(res).message).toBe(message);
      },
    );

    it('si la cuenta que choca está desactivada, lo dice y sugiere reactivarla', async () => {
      const s = await scenario();
      await t.prisma.user.update({
        where: { id: s.user.id },
        data: { inactivatedAt: new Date(), inactivatedBy: 'SELF' },
      });

      const res = await register(
        registration(s.docs, { email: 'rosa@test.appuntao' }),
      ).expect(400);

      expect(body(res).message).toContain('pero está desactivada');
    });

    it('los datos de una cuenta anonimizada quedan libres', async () => {
      const s = await scenario();
      await t.prisma.user.update({
        where: { id: s.user.id },
        data: {
          email: null,
          phone: null,
          documentNumber: `deleted-${s.user.id}`,
          anonymizedAt: new Date(),
          inactivatedAt: new Date(),
        },
      });

      await register(
        registration(s.docs, {
          email: 'rosa@test.appuntao',
          phone: '3001112233',
          documentNumber: '1032876',
        }),
      ).expect(201);
    });

    it('dos registros a la vez con el mismo correo: uno entra y el otro responde 400, no 500', async () => {
      const s = await scenario();

      const results = await Promise.all([
        register(
          registration(s.docs, {
            phone: '3150000001',
            documentNumber: '70000001',
          }),
        ),
        register(
          registration(s.docs, {
            phone: '3150000002',
            documentNumber: '70000002',
          }),
        ),
      ]);

      expect(results.map((r) => r.status).sort()).toEqual([201, 400]);
    });

    it.each([
      ['nombre con números', { firstName: 'Ana2' }],
      ['cédula con letras', { documentNumber: '12AB45' }],
      ['contraseña sin números', { password: 'solo-letras' }],
      ['celular inválido', { phone: '12345' }],
      ['rol en el body', { role: 'ADMIN' }],
      ['sin correo', { email: '' }],
    ])('400 con %s', async (_label, extra) => {
      const s = await scenario();
      await register(registration(s.docs, extra)).expect(400);
    });

    it('el registro tiene límite: el intento 11 en una hora responde 429', async () => {
      await scenario();

      const statuses: number[] = [];
      for (let i = 0; i < 11; i++) statuses.push((await register({})).status);

      expect(statuses.slice(0, 10).every((st) => st === 400)).toBe(true);
      expect(statuses[10]).toBe(429);
    });
  });

  describe('ver usuarios', () => {
    it('cada uno se ve a sí mismo; a otro, 403; un ADMIN ve a cualquiera', async () => {
      const s = await scenario();

      const me = await s.asUser.get(`/api/users/${s.user.id}`).expect(200);
      expect(body(me)).not.toHaveProperty('password');
      await s.asUser.get(`/api/users/${s.other.id}`).expect(403);
      await s.asAdmin.get(`/api/users/${s.other.id}`).expect(200);
      await s.asAdmin.get('/api/users/no-existe').expect(404);
    });

    it('el listado es solo para ADMIN y sin las cuentas desactivadas', async () => {
      const s = await scenario();
      await t.prisma.user.update({
        where: { id: s.other.id },
        data: { inactivatedAt: new Date(), inactivatedBy: 'SELF' },
      });

      await s.asUser.get('/api/users').expect(403);
      const res = await s.asAdmin.get('/api/users').expect(200);

      const ids = (res.body as Body[]).map((u) => u.id as string);
      expect(ids.sort()).toEqual([s.user.id, s.adminUser.id].sort());
    });
  });

  describe('PATCH /api/users/:id (editar)', () => {
    it('el usuario cambia su nombre', async () => {
      const s = await scenario();

      const res = await s.asUser
        .patch(`/api/users/${s.user.id}`, { firstName: ' Rosa Elena ' })
        .expect(200);

      expect(body(res).firstName).toBe('Rosa Elena');
    });

    it.each([
      ['correo', { email: 'nuevo@test.appuntao' }],
      ['celular', { phone: '3201234567' }],
      ['documento', { documentNumber: '1032877' }],
      ['rol', { role: Role.ADMIN }],
    ])('el usuario no cambia su %s: 403', async (_label, data) => {
      const s = await scenario();

      await s.asUser.patch(`/api/users/${s.user.id}`, data).expect(403);

      const user = await t.prisma.user.findUniqueOrThrow({
        where: { id: s.user.id },
      });
      expect(user).toMatchObject({
        email: 'rosa@test.appuntao',
        role: Role.USER,
      });
    });

    it('nadie edita a otro, salvo un ADMIN', async () => {
      const s = await scenario();
      await s.asUser
        .patch(`/api/users/${s.other.id}`, { firstName: 'X' })
        .expect(403);
      await s.asAdmin
        .patch(`/api/users/${s.other.id}`, { firstName: 'Pedro José' })
        .expect(200);
    });

    it('un ADMIN cambia el correo: queda sin verificar', async () => {
      const s = await scenario();

      const res = await s.asAdmin
        .patch(`/api/users/${s.user.id}`, { email: 'Rosa.Nueva@test.appuntao' })
        .expect(200);

      expect(body(res)).toMatchObject({
        email: 'rosa.nueva@test.appuntao',
        emailVerifiedAt: null,
      });
    });

    it('un ADMIN no puede poner el correo de otra cuenta: 400, no 500', async () => {
      const s = await scenario();

      await s.asAdmin
        .patch(`/api/users/${s.user.id}`, { email: 'pedro@test.appuntao' })
        .expect(400);
    });

    it('un ADMIN no guarda un documento que no cumple la regla de su tipo', async () => {
      const s = await scenario();

      // Solo el número: se valida con el tipo guardado (CC).
      await s.asAdmin
        .patch(`/api/users/${s.user.id}`, { documentNumber: 'AB12' })
        .expect(400);
      // Solo el tipo: una cédula de 7 dígitos no es un NIT.
      await s.asAdmin
        .patch(`/api/users/${s.user.id}`, { documentType: 'NIT' })
        .expect(400);

      const user = await t.prisma.user.findUniqueOrThrow({
        where: { id: s.user.id },
      });
      expect(user).toMatchObject({
        documentType: 'CC',
        documentNumber: '1032876',
      });

      // La pareja completa y válida sí.
      await s.asAdmin
        .patch(`/api/users/${s.user.id}`, {
          documentType: 'NIT',
          documentNumber: '900.123.456-7',
        })
        .expect(200);
    });

    it.each([
      ['nombre en null', { firstName: null }],
      ['correo en null (ADMIN)', { email: null }],
      ['la contraseña', { password: 'OtraClave2026' }],
    ])('400 con %s', async (_label, data) => {
      const s = await scenario();
      await s.asAdmin.patch(`/api/users/${s.user.id}`, data).expect(400);
    });
  });

  describe('PATCH /api/users/me/password', () => {
    it('con la contraseña actual la cambia y cierra todas las sesiones', async () => {
      const s = await scenario();
      const { refreshToken } = body(
        await api()
          .post('/api/auth/login')
          .send({
            identifier: 'rosa@test.appuntao',
            password: PASSWORD,
            deviceId: 'device-1234',
          })
          .expect(201),
      );

      await s.asUser
        .patch('/api/users/me/password', {
          currentPassword: PASSWORD,
          newPassword: 'NuevaClave2026',
        })
        .expect(200);

      await api()
        .post('/api/auth/refresh')
        .set('x-refresh-token', refreshToken as string)
        .expect(401);
      await api()
        .post('/api/auth/login')
        .send({
          identifier: 'rosa@test.appuntao',
          password: 'NuevaClave2026',
          deviceId: 'device-1234',
        })
        .expect(201);
    });

    it('con la actual equivocada responde 400 y no la cambia', async () => {
      const s = await scenario();

      const res = await s.asUser
        .patch('/api/users/me/password', {
          currentPassword: 'otra-clave-9',
          newPassword: 'NuevaClave2026',
        })
        .expect(400);

      expect(body(res).message).toBe('La contraseña actual no es correcta');
      await api()
        .post('/api/auth/login')
        .send({
          identifier: 'rosa@test.appuntao',
          password: PASSWORD,
          deviceId: 'device-1234',
        })
        .expect(201);
    });

    it('5 intentos cada 15 minutos: el sexto responde 429 aunque traiga la contraseña correcta', async () => {
      const s = await scenario();
      const attempt = (currentPassword: string) =>
        s.asUser.patch('/api/users/me/password', {
          currentPassword,
          newPassword: 'NuevaClave2026',
        });

      for (let i = 0; i < 5; i++) await attempt('otra-clave-9').expect(400);
      await attempt(PASSWORD).expect(429);
    });

    it('una contraseña nueva débil responde 400', async () => {
      const s = await scenario();
      await s.asUser
        .patch('/api/users/me/password', {
          currentPassword: PASSWORD,
          newPassword: 'corta',
        })
        .expect(400);
    });
  });

  describe('GET /api/users/me/dashboard', () => {
    it('sus negocios (también los cerrados), donde trabaja y donde es cliente, sin repetir ni negocios cerrados ajenos', async () => {
      const s = await scenario();
      await createBusiness(t.prisma, s.user.id, 'Propio');
      const ownClosed = await createBusiness(
        t.prisma,
        s.user.id,
        'Propio cerrado',
      );
      await t.prisma.business.update({
        where: { id: ownClosed.id },
        data: { inactivatedAt: new Date() },
      });
      const work = await createBusiness(t.prisma, s.other.id, 'Donde trabaja');
      await addMember(t.prisma, work.id, s.user.id, BusinessUserRole.CASHIER);
      const workClosed = await createBusiness(
        t.prisma,
        s.other.id,
        'Trabajo cerrado',
      );
      await addMember(
        t.prisma,
        workClosed.id,
        s.user.id,
        BusinessUserRole.VIEWER,
      );
      await t.prisma.business.update({
        where: { id: workClosed.id },
        data: { inactivatedAt: new Date() },
      });
      const client = await createDebtor(t.prisma, work.id, 'Rosa', {
        userId: s.user.id,
      });
      await createDebtor(t.prisma, work.id, 'Rosa quitada', {
        userId: s.user.id,
        inactivatedAt: new Date(),
      });

      const res = await s.asUser.get('/api/users/me/dashboard').expect(200);

      const names = (rows: Body[]) =>
        rows.map(
          (r) => (r.business ? (r.business as Body).name : r.name) as string,
        );
      expect(names(body(res).ownedBusinesses as Body[]).sort()).toEqual([
        'Propio',
        'Propio cerrado',
      ]);
      expect(names(body(res).workingBusinesses as Body[])).toEqual([
        'Donde trabaja',
      ]);
      expect(
        (body(res).clientBusinesses as Body[]).map((d) => d.id as string),
      ).toEqual([client.id]);
    });
  });

  it('un ADMIN de la plataforma no es miembro de los negocios por serlo', async () => {
    const s = await scenario();
    const business = await createBusiness(t.prisma, s.user.id, 'Privado');

    await asMember(t.app, await t.tokenFor(s.adminUser), business.id)
      .get('/api/debtors')
      .expect(403);
  });
});
