import {
  AuthLogEvent,
  BusinessUserRole,
  DebtStatus,
  InactivationSource,
  InvitationStatus,
  LegalAudience,
  OwnershipTransferStatus,
  PaymentType,
  Role,
} from '@prisma/client';
import request, { Response } from 'supertest';
import { AccountLifecycleService } from 'src/account-lifecycle/account-lifecycle.service';
import {
  addMember,
  createBusiness,
  createDebt,
  createDebtor,
  createDebtorInvitation,
  createLegalDocument,
  createUser,
} from './db/factories';
import { asMember, createTestApp, resetDatabase, TestApp } from './db/test-app';

/**
 * Account-lifecycle por HTTP contra la base de pruebas (`appuntao_test`):
 * desactivar y eliminar la cuenta, las acciones del ADMIN, la transferencia
 * del negocio, y la tarea diaria (anonimizar, vencer, purgar negocios
 * cerrados), que se llama directo con la fecha que se quiera. Ver
 * docs/pruebas.md.
 */

type Body = Record<string, any>;
const body = (res: Response) => res.body as Body;
const PASSWORD = 'clave-segura-1';
const DAY = 24 * 60 * 60 * 1000;
const MONTH = 30 * DAY;

describe('Account-lifecycle (base real)', () => {
  let t: TestApp;
  let lifecycle: AccountLifecycleService;

  beforeAll(async () => {
    t = await createTestApp();
    lifecycle = t.app.get(AccountLifecycleService);
  });

  afterAll(async () => {
    await t.close();
  });

  const api = () => request(t.app.getHttpServer());

  /**
   * Una dueña con su negocio (con un cliente y una deuda), un cajero que
   * trabaja allí y un ADMIN de la plataforma. Hay publicado un documento
   * para negocios.
   */
  async function scenario() {
    await resetDatabase(t.prisma);
    t.resetLimits();
    t.emails.length = 0;
    const businessTerms = await createLegalDocument(t.prisma, {
      code: 'TERMINOS_NEGOCIO',
      audience: LegalAudience.BUSINESS_OWNERS,
    });
    const owner = await createUser(t.prisma, 'Dueña', {
      password: PASSWORD,
      email: 'duena@test.appuntao',
    });
    const cashier = await createUser(t.prisma, 'Cajero', {
      password: PASSWORD,
      email: 'cajero@test.appuntao',
    });
    const adminUser = await createUser(t.prisma, 'Soporte', {
      role: Role.ADMIN,
    });
    const business = await createBusiness(t.prisma, owner.id, 'La Esquina');
    await addMember(
      t.prisma,
      business.id,
      cashier.id,
      BusinessUserRole.CASHIER,
    );
    const debtor = await createDebtor(t.prisma, business.id, 'Cliente');

    const as = async (user: { id: string }, businessId = business.id) =>
      asMember(t.app, await t.tokenFor(user), businessId);

    return {
      businessTerms: businessTerms!,
      owner,
      cashier,
      adminUser,
      business,
      debtor,
      as,
      asOwner: await as(owner),
      asCashier: await as(cashier),
      asAdmin: await as(adminUser),
      // Las acciones del ADMIN se hacen desde el backoffice (/api/admin).
      backoffice: asMember(t.app, await t.adminTokenFor(adminUser), ''),
    };
  }

  type S = Awaited<ReturnType<typeof scenario>>;

  const login = (identifier: string, extra: object = {}) =>
    api()
      .post('/api/auth/login')
      .send({
        identifier,
        password: PASSWORD,
        deviceId: 'device-1234',
        ...extra,
      });

  const userOf = (id: string) =>
    t.prisma.user.findUniqueOrThrow({ where: { id } });

  const events = async (userId: string) =>
    (
      await t.prisma.authLog.findMany({
        where: { userId },
        orderBy: { createdAt: 'asc' },
        select: { event: true },
      })
    ).map((e) => e.event);

  describe('desactivar la cuenta propia', () => {
    it('con la contraseña: queda desactivada por ella, se cierran las sesiones y el token deja de servir', async () => {
      const s = await scenario();
      const { refreshToken } = body(
        await login('duena@test.appuntao').expect(201),
      );

      await s.asOwner
        .post('/api/users/me/deactivate', { password: PASSWORD })
        .expect(201);

      expect(await userOf(s.owner.id)).toMatchObject({
        inactivatedBy: InactivationSource.SELF,
        deletionScheduledAt: null,
      });
      await api()
        .post('/api/auth/refresh')
        .set('x-refresh-token', refreshToken as string)
        .expect(401);
      await s.asOwner.get('/api/business').expect(401);
      // El negocio sigue abierto: el equipo puede trabajar.
      await s.asCashier.get('/api/debtors').expect(200);
      await login('duena@test.appuntao', { reactivate: true }).expect(201);
    });

    it('con la contraseña equivocada responde 400, se registra y no cambia nada', async () => {
      const s = await scenario();

      await s.asOwner
        .post('/api/users/me/deactivate', { password: 'otra-clave-9' })
        .expect(400);

      expect((await userOf(s.owner.id)).inactivatedAt).toBeNull();
      expect(await events(s.owner.id)).toEqual([
        AuthLogEvent.PASSWORD_CONFIRM_FAILED,
      ]);
    });

    it('el límite de 5 confirmaciones se comparte entre desactivar, eliminar, transferir y cambiar la contraseña', async () => {
      const s = await scenario();
      const wrong = { password: 'otra-clave-9' };

      await s.asOwner.post('/api/users/me/deactivate', wrong).expect(400);
      await s.asOwner.post('/api/users/me/deletion', wrong).expect(400);
      await s.asOwner
        .post(`/api/business/${s.business.id}/ownership-transfer`, {
          ...wrong,
          toUserId: s.cashier.id,
        })
        .expect(400);
      await s.asOwner
        .patch('/api/users/me/password', {
          currentPassword: 'otra-clave-9',
          newPassword: 'NuevaClave2026',
        })
        .expect(400);
      await s.asOwner.post('/api/users/me/deactivate', wrong).expect(400);

      await s.asOwner
        .post('/api/users/me/deactivate', { password: PASSWORD })
        .expect(429);
      expect(await events(s.owner.id)).toContain(
        AuthLogEvent.PASSWORD_CONFIRM_BLOCKED,
      );
    });
  });

  describe('eliminar la cuenta propia', () => {
    it('la vista previa muestra sus negocios activos: clientes, saldo, a quién transferir y la última descarga', async () => {
      const s = await scenario();
      await createDebt(t.prisma, {
        businessId: s.business.id,
        debtorId: s.debtor.id,
        createdBy: s.owner.id,
        amount: '120.50',
      });
      await createDebt(t.prisma, {
        businessId: s.business.id,
        debtorId: s.debtor.id,
        createdBy: s.owner.id,
        amount: 99,
        status: DebtStatus.CANCELLED,
      });
      await createDebtor(t.prisma, s.business.id, 'Quitado', {
        inactivatedAt: new Date(),
      });
      const closed = await createBusiness(t.prisma, s.owner.id, 'Cerrado');
      await t.prisma.business.update({
        where: { id: closed.id },
        data: { inactivatedAt: new Date() },
      });
      await s.asOwner.get(`/api/business/${s.business.id}/export`).expect(200);

      const res = await s.asOwner
        .get('/api/users/me/deletion-preview')
        .expect(200);

      expect(body(res).gracePeriodDays).toBe(15);
      const [preview] = body(res).ownedBusinesses as Body[];
      expect(body(res).ownedBusinesses).toHaveLength(1);
      expect(preview).toMatchObject({
        id: s.business.id,
        debtorsCount: 1,
        pendingBalance: 120.5,
        transferCandidates: [
          { userId: s.cashier.id, role: BusinessUserRole.CASHIER },
        ],
        pendingTransfer: null,
      });
      expect(preview.lastExportedAt).toEqual(expect.any(String));
    });

    it('si es dueña de negocios activos tiene que confirmar el cierre; luego queda programada a 15 días', async () => {
      const s = await scenario();

      const noAck = await s.asOwner
        .post('/api/users/me/deletion', { password: PASSWORD })
        .expect(400);
      expect(body(noAck)).toMatchObject({
        error: 'BUSINESS_CLOSURE_ACK_REQUIRED',
        ownedBusinesses: [expect.objectContaining({ id: s.business.id })],
      });
      expect((await userOf(s.owner.id)).inactivatedAt).toBeNull();

      const res = await s.asOwner
        .post('/api/users/me/deletion', {
          password: PASSWORD,
          acknowledgeBusinessClosure: true,
        })
        .expect(201);

      const scheduled = new Date(body(res).deletionScheduledAt as string);
      expect(scheduled.getTime() - Date.now()).toBeGreaterThan(14.9 * DAY);
      expect(scheduled.getTime() - Date.now()).toBeLessThanOrEqual(15 * DAY);
      expect(await userOf(s.owner.id)).toMatchObject({
        inactivatedBy: InactivationSource.SELF,
        deletionScheduledAt: scheduled,
      });
      // Hasta que se anonimice, el negocio sigue abierto.
      await s.asCashier.get('/api/debtors').expect(200);
    });

    it('quien no es dueña no tiene que confirmar nada', async () => {
      const s = await scenario();
      await s.asCashier
        .post('/api/users/me/deletion', { password: PASSWORD })
        .expect(201);
    });
  });

  describe('acciones del ADMIN (desde el backoffice)', () => {
    const REASON = 'Prueba de soporte con motivo';

    it('desactivar: la cuenta queda bloqueada, se detiene la eliminación pendiente y no se reactiva desde el login', async () => {
      const s = await scenario();
      await s.asCashier
        .post('/api/users/me/deletion', { password: PASSWORD })
        .expect(201);

      await s.backoffice
        .post(`/api/admin/users/${s.cashier.id}/deactivate`, { reason: REASON })
        .expect(200);

      expect(await userOf(s.cashier.id)).toMatchObject({
        inactivatedBy: InactivationSource.ADMIN,
        deletionScheduledAt: null,
      });
      const res = await login('cajero@test.appuntao', {
        reactivate: true,
      }).expect(403);
      expect(body(res).error).toBe('ACCOUNT_DISABLED');
    });

    it('reactivar: vuelve a entrar; si está activa o pidió eliminarla responde 400', async () => {
      const s = await scenario();
      await s.backoffice
        .post(`/api/admin/users/${s.cashier.id}/reactivate`, { reason: REASON })
        .expect(400);

      await s.backoffice
        .post(`/api/admin/users/${s.cashier.id}/deactivate`, { reason: REASON })
        .expect(200);
      await s.backoffice
        .post(`/api/admin/users/${s.cashier.id}/reactivate`, { reason: REASON })
        .expect(200);
      await login('cajero@test.appuntao').expect(201);

      await s.asCashier
        .post('/api/users/me/deletion', { password: PASSWORD })
        .expect(201);
      const res = await s.backoffice
        .post(`/api/admin/users/${s.cashier.id}/reactivate`, { reason: REASON })
        .expect(400);
      expect(body(res).message).toBe(
        'El usuario pidió eliminar su cuenta: solo él puede cancelarlo',
      );
    });

    it('no se desactiva a sí mismo (403), no toca cuentas anonimizadas y un usuario normal no tiene acceso (401)', async () => {
      const s = await scenario();
      await s.backoffice
        .post(`/api/admin/users/${s.adminUser.id}/deactivate`, {
          reason: REASON,
        })
        .expect(403);
      // Con el token de la app, la ruta del backoffice no sirve.
      await s.asOwner
        .post(`/api/admin/users/${s.cashier.id}/deactivate`, { reason: REASON })
        .expect(401);

      await lifecycle.anonymize(s.cashier.id);
      await s.backoffice
        .post(`/api/admin/users/${s.cashier.id}/deactivate`, { reason: REASON })
        .expect(400);
      await s.backoffice
        .post(`/api/admin/users/${s.cashier.id}/reactivate`, { reason: REASON })
        .expect(400);
    });
  });

  describe('transferir el negocio', () => {
    const propose = (s: S, toUserId: string, password = PASSWORD) =>
      s.asOwner.post(`/api/business/${s.business.id}/ownership-transfer`, {
        toUserId,
        password,
      });

    it('la dueña propone al cajero: queda pendiente, la ven las dos partes y nadie más', async () => {
      const s = await scenario();
      const outsider = await createUser(t.prisma, 'Extraño');

      const res = await propose(s, s.cashier.id).expect(201);

      expect(body(res)).toMatchObject({
        status: OwnershipTransferStatus.PENDING,
      });
      const pending = (as: Awaited<ReturnType<S['as']>>) =>
        as.get(`/api/business/${s.business.id}/ownership-transfer`).expect(200);
      expect(body(await pending(s.asOwner)).id).toBe(body(res).id);
      expect(body(await pending(s.asCashier)).id).toBe(body(res).id);
      expect((await pending(await s.as(outsider))).body).toEqual({});
      const incoming = await s.asCashier
        .get('/api/business/ownership-transfers/incoming')
        .expect(200);
      expect((incoming.body as Body[]).map((tr) => tr.id as string)).toEqual([
        body(res).id as string,
      ]);
    });

    it.each([
      ['a sí misma', (s: S) => propose(s, s.owner.id), 400],
      [
        'a quien no es del equipo',
        async (s: S) => propose(s, (await createUser(t.prisma, 'X')).id),
        400,
      ],
      [
        'con la contraseña equivocada',
        (s: S) => propose(s, s.cashier.id, 'otra-clave-9'),
        400,
      ],
    ])('no se propone %s', async (_label, call, status) => {
      const s = await scenario();
      expect((await call(s)).status).toBe(status);
      expect(await t.prisma.businessOwnershipTransfer.count()).toBe(0);
    });

    it('solo la dueña propone, y una segunda propuesta pendiente responde 409', async () => {
      const s = await scenario();
      await s.asCashier
        .post(`/api/business/${s.business.id}/ownership-transfer`, {
          toUserId: s.owner.id,
          password: PASSWORD,
        })
        .expect(403);

      await propose(s, s.cashier.id).expect(201);
      await propose(s, s.cashier.id).expect(409);
    });

    it('aceptar exige los documentos para negocios; con ellos, el cajero queda de dueño y la dueña de administradora', async () => {
      const s = await scenario();
      const id = body(await propose(s, s.cashier.id).expect(201)).id as string;
      const accept = (docs?: string[]) =>
        s.asCashier.post(
          `/api/business/ownership-transfers/${id}/accept`,
          docs ? { acceptedLegalDocumentIds: docs } : {},
        );

      await accept().expect(400);
      const res = await accept([s.businessTerms.id]).expect(201);

      expect(body(res).message).toBe('Ahora eres el dueño de La Esquina');
      expect(
        (
          await t.prisma.business.findUniqueOrThrow({
            where: { id: s.business.id },
          })
        ).ownerId,
      ).toBe(s.cashier.id);
      const roles = await t.prisma.businessUser.findMany({
        where: { businessId: s.business.id },
        select: { userId: true, role: true },
      });
      expect(roles).toEqual(
        expect.arrayContaining([
          { userId: s.cashier.id, role: BusinessUserRole.OWNER },
          { userId: s.owner.id, role: BusinessUserRole.ADMIN },
        ]),
      );
      expect(t.emails.map((e) => [e.method, e.args[0]])).toEqual([
        ['sendOwnershipTransferResponse', 'duena@test.appuntao'],
      ]);
      await accept([s.businessTerms.id]).expect(409);
    });

    it('se acepta aunque la dueña ya haya pedido eliminar su cuenta', async () => {
      const s = await scenario();
      const id = body(await propose(s, s.cashier.id).expect(201)).id as string;
      await s.asOwner
        .post('/api/users/me/deletion', {
          password: PASSWORD,
          acknowledgeBusinessClosure: true,
        })
        .expect(201);

      await s.asCashier
        .post(`/api/business/ownership-transfers/${id}/accept`, {
          acceptedLegalDocumentIds: [s.businessTerms.id],
        })
        .expect(201);
    });

    it('si sacaron al cajero del equipo, aceptar responde 400 y la propuesta queda cancelada', async () => {
      const s = await scenario();
      const id = body(await propose(s, s.cashier.id).expect(201)).id as string;
      await t.prisma.businessUser.deleteMany({
        where: { businessId: s.business.id, userId: s.cashier.id },
      });

      const res = await s.asCashier
        .post(`/api/business/ownership-transfers/${id}/accept`, {
          acceptedLegalDocumentIds: [s.businessTerms.id],
        })
        .expect(400);

      expect(body(res).message).toBe('Ya no eres miembro de este negocio');
      expect(
        (
          await t.prisma.businessOwnershipTransfer.findUniqueOrThrow({
            where: { id },
          })
        ).status,
      ).toBe(OwnershipTransferStatus.CANCELLED);
    });

    it('con 10 negocios propios no acepta, y la propuesta sigue pendiente', async () => {
      const s = await scenario();
      const id = body(await propose(s, s.cashier.id).expect(201)).id as string;
      for (let i = 0; i < 10; i++) {
        await createBusiness(t.prisma, s.cashier.id, `Del cajero ${i}`);
      }

      await s.asCashier
        .post(`/api/business/ownership-transfers/${id}/accept`, {
          acceptedLegalDocumentIds: [s.businessTerms.id],
        })
        .expect(400);

      expect(
        (
          await t.prisma.businessOwnershipTransfer.findUniqueOrThrow({
            where: { id },
          })
        ).status,
      ).toBe(OwnershipTransferStatus.PENDING);
    });

    it('rechazar avisa a la dueña; cancelar la deja cancelada; el historial muestra las resueltas', async () => {
      const s = await scenario();
      const first = body(await propose(s, s.cashier.id).expect(201));
      await s.asCashier
        .post(`/api/business/ownership-transfers/${first.id as string}/reject`)
        .expect(201);
      expect(t.emails.map((e) => e.method)).toEqual([
        'sendOwnershipTransferResponse',
      ]);

      await propose(s, s.cashier.id).expect(201);
      await s.asOwner
        .delete(`/api/business/${s.business.id}/ownership-transfer`)
        .expect(200);
      await s.asOwner
        .delete(`/api/business/${s.business.id}/ownership-transfer`)
        .expect(404);

      const history = await s.asOwner
        .get(`/api/business/${s.business.id}/ownership-transfers/history`)
        .expect(200);
      expect(
        (history.body as Body[]).map((h) => h.status as string).sort(),
      ).toEqual([
        OwnershipTransferStatus.CANCELLED,
        OwnershipTransferStatus.REJECTED,
      ]);
    });

    it('vencida: aceptarla responde 400 y queda vencida; el historial ya la muestra vencida', async () => {
      const s = await scenario();
      const id = body(await propose(s, s.cashier.id).expect(201)).id as string;
      await t.prisma.businessOwnershipTransfer.update({
        where: { id },
        data: { expiresAt: new Date(Date.now() - 1000) },
      });

      const history = await s.asOwner
        .get(`/api/business/${s.business.id}/ownership-transfers/history`)
        .expect(200);
      expect((history.body as Body[])[0].status).toBe(
        OwnershipTransferStatus.EXPIRED,
      );

      await s.asCashier
        .post(`/api/business/ownership-transfers/${id}/accept`, {
          acceptedLegalDocumentIds: [s.businessTerms.id],
        })
        .expect(400);
      expect(
        (
          await t.prisma.businessOwnershipTransfer.findUniqueOrThrow({
            where: { id },
          })
        ).status,
      ).toBe(OwnershipTransferStatus.EXPIRED);
    });

    it('otra cuenta no acepta ni rechaza una propuesta que no es suya: 404', async () => {
      const s = await scenario();
      const id = body(await propose(s, s.cashier.id).expect(201)).id as string;

      await s.asOwner
        .post(`/api/business/ownership-transfers/${id}/accept`)
        .expect(404);
      await s.asOwner
        .post(`/api/business/ownership-transfers/${id}/reject`)
        .expect(404);
    });
  });

  describe('tarea diaria', () => {
    it('anonimiza una eliminación vencida: borra lo personal y conserva lo del negocio', async () => {
      const s = await scenario();
      // El cajero es cliente de otro negocio y tiene una transferencia pendiente.
      const other = await createBusiness(t.prisma, s.adminUser.id, 'Otro');
      const client = await createDebtor(t.prisma, other.id, 'Cajero', {
        userId: s.cashier.id,
      });
      const debt = await createDebt(t.prisma, {
        businessId: s.business.id,
        debtorId: s.debtor.id,
        createdBy: s.cashier.id,
        amount: 50,
      });
      const transfer = await t.prisma.businessOwnershipTransfer.create({
        data: {
          businessId: s.business.id,
          fromUserId: s.owner.id,
          toUserId: s.cashier.id,
          // Vence después de la fecha de la corrida: así la cancela la
          // anonimización y no la marca vencida la propia tarea.
          expiresAt: new Date(Date.now() + 30 * DAY),
        },
      });
      const consentDoc = await createLegalDocument(t.prisma, {
        code: 'TERMINOS',
      });
      await t.prisma.userConsent.create({
        data: { userId: s.cashier.id, documentId: consentDoc!.id },
      });
      await login('cajero@test.appuntao').expect(201);
      await s.asCashier
        .post('/api/users/me/deletion', { password: PASSWORD })
        .expect(201);

      const result = await lifecycle.runMaintenance(
        new Date(Date.now() + 16 * DAY),
      );

      expect(result.deletionsProcessed).toBe(1);
      expect(await userOf(s.cashier.id)).toMatchObject({
        firstName: 'Usuario',
        lastName: 'eliminado',
        email: null,
        phone: null,
        password: null,
        documentNumber: `deleted-${s.cashier.id}`,
        deletionScheduledAt: null,
        anonymizedAt: expect.any(Date) as unknown,
      });
      expect(
        await t.prisma.businessUser.count({ where: { userId: s.cashier.id } }),
      ).toBe(0);
      expect(
        (await t.prisma.debtor.findUniqueOrThrow({ where: { id: client.id } }))
          .userId,
      ).toBeNull();
      expect(
        (
          await t.prisma.businessOwnershipTransfer.findUniqueOrThrow({
            where: { id: transfer.id },
          })
        ).status,
      ).toBe(OwnershipTransferStatus.CANCELLED);
      expect(
        (
          await t.prisma.userConsent.findFirstOrThrow({
            where: { userId: s.cashier.id },
          })
        ).revokedAt,
      ).not.toBeNull();
      expect(
        await t.prisma.refreshToken.count({ where: { userId: s.cashier.id } }),
      ).toBe(0);
      // Lo del negocio se queda: la deuda que registró sigue ahí.
      expect(
        await t.prisma.debt.findUnique({ where: { id: debt.id } }),
      ).not.toBeNull();
      expect(await events(s.cashier.id)).toContain(
        AuthLogEvent.ACCOUNT_ANONYMIZED,
      );

      // Corre otra vez y no hace nada.
      const again = await lifecycle.runMaintenance(
        new Date(Date.now() + 17 * DAY),
      );
      expect(again.deletionsProcessed).toBe(0);
    });

    it('al anonimizar a una dueña se cierran sus negocios', async () => {
      const s = await scenario();
      await s.asOwner
        .post('/api/users/me/deletion', {
          password: PASSWORD,
          acknowledgeBusinessClosure: true,
        })
        .expect(201);

      await lifecycle.runMaintenance(new Date(Date.now() + 16 * DAY));

      expect(
        (
          await t.prisma.business.findUniqueOrThrow({
            where: { id: s.business.id },
          })
        ).inactivatedAt,
      ).not.toBeNull();
      await s.asCashier.get('/api/debtors').expect(400);
    });

    it('antes del plazo no toca nada; una cuenta desactivada se anonimiza a los 48 meses', async () => {
      const s = await scenario();
      await s.asCashier
        .post('/api/users/me/deletion', { password: PASSWORD })
        .expect(201);
      await t.prisma.user.update({
        where: { id: s.owner.id },
        data: {
          inactivatedAt: new Date(Date.now() - 49 * MONTH),
          inactivatedBy: InactivationSource.SELF,
        },
      });
      const recent = await createUser(t.prisma, 'Reciente', {
        inactivatedAt: new Date(Date.now() - 12 * MONTH),
        inactivatedBy: InactivationSource.SELF,
      });

      const result = await lifecycle.runMaintenance();

      expect(result).toMatchObject({
        deletionsProcessed: 0,
        inactiveAnonymized: 1,
      });
      expect((await userOf(s.owner.id)).anonymizedAt).not.toBeNull();
      expect((await userOf(s.cashier.id)).anonymizedAt).toBeNull();
      expect((await userOf(recent.id)).anonymizedAt).toBeNull();
    });

    it('purga un negocio cerrado hace más de 6 meses con todo lo suyo, y deja los demás', async () => {
      const s = await scenario();
      const debt = await createDebt(t.prisma, {
        businessId: s.business.id,
        debtorId: s.debtor.id,
        createdBy: s.owner.id,
        amount: 100,
      });
      const group = await t.prisma.paymentGroup.create({
        data: {
          businessId: s.business.id,
          debtorId: s.debtor.id,
          totalAmount: 40,
          createdBy: s.owner.id,
        },
      });
      const payment = await t.prisma.payment.create({
        data: {
          debtId: debt.id,
          businessId: s.business.id,
          amount: 40,
          type: PaymentType.PAYMENT,
          createdBy: s.owner.id,
          paymentGroupId: group.id,
        },
      });
      // Un reverso apunta a otro pago del mismo negocio.
      await t.prisma.payment.create({
        data: {
          debtId: debt.id,
          businessId: s.business.id,
          amount: 40,
          type: PaymentType.REVERSAL,
          createdBy: s.owner.id,
          reversedPaymentId: payment.id,
        },
      });
      await createDebtorInvitation(t.prisma, {
        businessId: s.business.id,
        debtorId: s.debtor.id,
        createdById: s.owner.id,
      });
      await t.prisma.businessOwnershipTransfer.create({
        data: {
          businessId: s.business.id,
          fromUserId: s.owner.id,
          toUserId: s.cashier.id,
          status: OwnershipTransferStatus.CANCELLED,
          expiresAt: new Date(),
        },
      });
      await s.asOwner.get(`/api/business/${s.business.id}/export`).expect(200);
      await t.prisma.auditLog.create({
        data: {
          action: 'DEBTOR_CREATED',
          entity: 'Debtor',
          entityId: s.debtor.id,
          meta: { name: 'Cliente' },
        },
      });
      await t.prisma.business.update({
        where: { id: s.business.id },
        data: { inactivatedAt: new Date(Date.now() - 7 * MONTH) },
      });
      const keep = await createBusiness(
        t.prisma,
        s.adminUser.id,
        'Cerrado hace poco',
      );
      await t.prisma.business.update({
        where: { id: keep.id },
        data: { inactivatedAt: new Date(Date.now() - MONTH) },
      });

      const result = await lifecycle.runMaintenance();

      expect(result.businessesPurged).toBe(1);
      expect(
        await t.prisma.business.findUnique({ where: { id: s.business.id } }),
      ).toBeNull();
      for (const count of await Promise.all([
        t.prisma.debtor.count({ where: { businessId: s.business.id } }),
        t.prisma.debt.count({ where: { businessId: s.business.id } }),
        t.prisma.payment.count({ where: { businessId: s.business.id } }),
        t.prisma.paymentGroup.count({ where: { businessId: s.business.id } }),
        t.prisma.invitation.count({ where: { businessId: s.business.id } }),
        t.prisma.businessUser.count({ where: { businessId: s.business.id } }),
        t.prisma.businessOwnershipTransfer.count({
          where: { businessId: s.business.id },
        }),
        t.prisma.auditLog.count({ where: { entityId: s.debtor.id } }),
      ])) {
        expect(count).toBe(0);
      }
      const kept = await t.prisma.auditLog.findMany({
        where: { entityId: s.business.id },
        select: { action: true },
      });
      expect(kept.map((a) => a.action).sort()).toEqual([
        'BUSINESS_DATA_EXPORTED',
        'BUSINESS_PURGED',
      ]);
      expect(
        await t.prisma.business.findUnique({ where: { id: keep.id } }),
      ).not.toBeNull();
      // Las cuentas no se tocan.
      expect((await userOf(s.owner.id)).anonymizedAt).toBeNull();
    });

    it('vence invitaciones y transferencias, y borra eventos de seguridad de más de 12 meses y códigos de más de una semana', async () => {
      const s = await scenario();
      const invitation = await createDebtorInvitation(t.prisma, {
        businessId: s.business.id,
        debtorId: s.debtor.id,
        createdById: s.owner.id,
      });
      await t.prisma.invitation.update({
        where: { id: invitation.id },
        data: { expiresAt: new Date(Date.now() - 1000) },
      });
      const transfer = await t.prisma.businessOwnershipTransfer.create({
        data: {
          businessId: s.business.id,
          fromUserId: s.owner.id,
          toUserId: s.cashier.id,
          expiresAt: new Date(Date.now() - 1000),
        },
      });
      await t.prisma.authLog.createMany({
        data: [
          {
            event: AuthLogEvent.LOGIN_SUCCESS,
            userId: s.owner.id,
            createdAt: new Date(Date.now() - 13 * MONTH),
          },
          {
            event: AuthLogEvent.LOGIN_SUCCESS,
            userId: s.owner.id,
            createdAt: new Date(Date.now() - 11 * MONTH),
          },
        ],
      });
      await t.prisma.passwordReset.createMany({
        data: [
          {
            userId: s.owner.id,
            codeHash: 'x',
            expiresAt: new Date(),
            createdAt: new Date(Date.now() - 8 * DAY),
          },
          {
            userId: s.owner.id,
            codeHash: 'y',
            expiresAt: new Date(),
            createdAt: new Date(Date.now() - 2 * DAY),
          },
        ],
      });

      const result = await lifecycle.runMaintenance();

      expect(result).toMatchObject({
        invitationsExpired: 1,
        transfersExpired: 1,
        authLogsDeleted: 1,
        passwordResetsDeleted: 1,
      });
      expect(
        (
          await t.prisma.invitation.findUniqueOrThrow({
            where: { id: invitation.id },
          })
        ).status,
      ).toBe(InvitationStatus.EXPIRED);
      expect(
        (
          await t.prisma.businessOwnershipTransfer.findUniqueOrThrow({
            where: { id: transfer.id },
          })
        ).status,
      ).toBe(OwnershipTransferStatus.EXPIRED);
      expect(await t.prisma.authLog.count()).toBe(1);
      expect(await t.prisma.passwordReset.count()).toBe(1);
    });
  });
});
