import {
  BusinessUserRole,
  DebtStatus,
  InvitationStatus,
  LegalAudience,
  OwnershipTransferStatus,
  PaymentType,
} from '@prisma/client';
import { Response } from 'supertest';
import {
  addMember,
  createBusiness,
  createDebt,
  createDebtor,
  createDebtorInvitation,
  createLegalDocument,
  createUser,
  debtState,
} from './db/factories';
import { asMember, createTestApp, resetDatabase, TestApp } from './db/test-app';

/**
 * Business por HTTP contra la base de pruebas (`appuntao_test`): crear con
 * los documentos para negocios, el tope de 10, listar, editar, cerrar,
 * reabrir y descargar. Ver docs/pruebas.md.
 */

type Body = Record<string, any>;
const body = (res: Response) => res.body as Body;
const ids = (res: Response) =>
  (body(res).data as Body[]).map((b) => b.id as string);
const MONTH = 30 * 24 * 60 * 60 * 1000;

describe('Business (base real)', () => {
  let t: TestApp;

  beforeAll(async () => {
    t = await createTestApp();
  });

  afterAll(async () => {
    await t.close();
  });

  /**
   * Un dueño con su negocio, una administradora y un extraño. Hay publicado
   * un documento obligatorio para negocios.
   */
  async function scenario() {
    await resetDatabase(t.prisma);
    const terms = await createLegalDocument(t.prisma, {
      code: 'TERMINOS_NEGOCIO',
      audience: LegalAudience.BUSINESS_OWNERS,
    });
    const ownerUser = await createUser(t.prisma, 'Dueño');
    const adminUser = await createUser(t.prisma, 'Administradora');
    const strangerUser = await createUser(t.prisma, 'Extraño');
    const business = await createBusiness(t.prisma, ownerUser.id, 'La Esquina');
    await addMember(
      t.prisma,
      business.id,
      adminUser.id,
      BusinessUserRole.ADMIN,
    );

    const as = async (user: { id: string }, businessId = business.id) =>
      asMember(t.app, await t.tokenFor(user), businessId);

    return {
      terms: terms!,
      business,
      ownerUser,
      adminUser,
      strangerUser,
      as,
      owner: await as(ownerUser),
      admin: await as(adminUser),
      stranger: await as(strangerUser),
    };
  }

  const close = (businessId: string, at = new Date()) =>
    t.prisma.business.update({
      where: { id: businessId },
      data: { inactivatedAt: at },
    });

  const auditActions = async (entityId: string) =>
    (
      await t.prisma.auditLog.findMany({
        where: { entityId },
        select: { action: true },
        orderBy: { createdAt: 'asc' },
      })
    ).map((a) => a.action);

  describe('POST /api/business (crear)', () => {
    it('crea con los documentos aceptados: dueño como OWNER, aceptación guardada y auditoría', async () => {
      const s = await scenario();

      const res = await s.stranger
        .post('/api/business', {
          name: '  Panadería Rosa  ',
          address: '   ',
          acceptedLegalDocumentIds: [s.terms.id],
        })
        .expect(201);

      const id = body(res).id as string;
      expect(body(res)).toMatchObject({
        name: 'Panadería Rosa',
        address: null,
        currency: 'COP',
        ownerId: s.strangerUser.id,
        inactivatedAt: null,
      });
      expect(
        await t.prisma.businessUser.findUniqueOrThrow({
          where: {
            businessId_userId: { businessId: id, userId: s.strangerUser.id },
          },
        }),
      ).toMatchObject({ role: BusinessUserRole.OWNER });
      expect(
        await t.prisma.userConsent.count({
          where: { userId: s.strangerUser.id, documentId: s.terms.id },
        }),
      ).toBe(1);
      expect(await auditActions(id)).toEqual(['BUSINESS_CREATED']);
    });

    it('sin aceptar los documentos responde 400 y no crea nada', async () => {
      const s = await scenario();

      const res = await s.stranger
        .post('/api/business', { name: 'Sin aceptar' })
        .expect(400);

      expect(body(res).message).toBe(
        'Debes aceptar la versión vigente de: Documento TERMINOS_NEGOCIO.',
      );
      expect(
        await t.prisma.business.count({
          where: { ownerId: s.strangerUser.id },
        }),
      ).toBe(0);
    });

    it('una versión vieja no sirve; con la vigente ya aceptada, el segundo negocio no la pide', async () => {
      const s = await scenario();
      const newer = await createLegalDocument(t.prisma, {
        code: 'TERMINOS_NEGOCIO',
        version: '2.0',
        publishedAt: new Date(Date.now() - 1000),
      });

      await s.stranger
        .post('/api/business', {
          name: 'Con la vieja',
          acceptedLegalDocumentIds: [s.terms.id],
        })
        .expect(400);
      await s.stranger
        .post('/api/business', {
          name: 'Primero',
          acceptedLegalDocumentIds: [newer!.id],
        })
        .expect(201);
      await s.stranger.post('/api/business', { name: 'Segundo' }).expect(201);
    });

    it('sin documentos para negocios publicados responde 503', async () => {
      const s = await scenario();
      await createLegalDocument(t.prisma, {
        code: 'POLITICA_NEGOCIO',
        audience: LegalAudience.BUSINESS_OWNERS,
        version: null,
      });

      await s.stranger
        .post('/api/business', {
          name: 'Sin política',
          acceptedLegalDocumentIds: [s.terms.id],
        })
        .expect(503);
    });

    it.each([
      ['nombre de solo espacios', { name: '   ' }],
      ['nombre de 101 caracteres', { name: 'a'.repeat(101) }],
      ['dirección de 201 caracteres', { name: 'Ok', address: 'a'.repeat(201) }],
      ['otra moneda', { name: 'Ok', currency: 'USD' }],
      ['un id que no es UUID', { name: 'Ok', acceptedLegalDocumentIds: ['x'] }],
      ['ownerId en el body', { name: 'Ok', ownerId: 'x' }],
    ])('400 con %s', async (_label, data) => {
      const s = await scenario();
      await s.stranger
        .post('/api/business', {
          acceptedLegalDocumentIds: [s.terms.id],
          ...data,
        })
        .expect(400);
    });

    it('tope de 10 negocios activos; los cerrados no cuentan', async () => {
      const s = await scenario();
      for (let i = 0; i < 9; i++) {
        await createBusiness(t.prisma, s.ownerUser.id, `Extra ${i}`);
      }

      const res = await s.owner
        .post('/api/business', {
          name: 'El once',
          acceptedLegalDocumentIds: [s.terms.id],
        })
        .expect(400);
      expect(body(res).message).toBe(
        'Ya tienes 10 negocios activos, el máximo. Cierra uno para abrir otro.',
      );

      await close(s.business.id);
      await s.owner
        .post('/api/business', {
          name: 'Ahora sí',
          acceptedLegalDocumentIds: [s.terms.id],
        })
        .expect(201);
    });

    it('con 9 activos, crear mientras otra creación tiene al usuario bloqueado espera y se rechaza', async () => {
      const s = await scenario();
      for (let i = 0; i < 8; i++) {
        await createBusiness(t.prisma, s.ownerUser.id, `Extra ${i}`);
      }
      let pending!: Promise<Response>;

      // Otra creación: toma al usuario como assertCanOwnAnotherBusiness y
      // deja el décimo negocio sin confirmar.
      await t.prisma.$transaction(
        async (tx) => {
          await tx.$queryRaw`SELECT id FROM "User" WHERE id = ${s.ownerUser.id} FOR UPDATE`;
          await tx.business.create({
            data: { ownerId: s.ownerUser.id, name: 'El décimo' },
          });
          pending = s.owner
            .post('/api/business', {
              name: 'El once',
              acceptedLegalDocumentIds: [s.terms.id],
            })
            .then((r) => r);
          await new Promise((r) => setTimeout(r, 500));
        },
        { timeout: 15_000 },
      );

      expect((await pending).status).toBe(400);
      expect(
        await t.prisma.business.count({
          where: { ownerId: s.ownerUser.id, inactivatedAt: null },
        }),
      ).toBe(10);
    });
  });

  describe('listar y ver', () => {
    it('GET /business: los activos donde es dueño o miembro, sin los cerrados ni los ajenos', async () => {
      const s = await scenario();
      const closed = await createBusiness(t.prisma, s.adminUser.id, 'Cerrado');
      await close(closed.id);
      const own = await createBusiness(t.prisma, s.adminUser.id, 'Propio');
      const foreign = await createBusiness(
        t.prisma,
        s.strangerUser.id,
        'Ajeno',
      );

      const res = await s.admin.get('/api/business').expect(200);

      expect(ids(res).sort()).toEqual([s.business.id, own.id].sort());
      expect(ids(res)).not.toContain(closed.id);
      expect(ids(res)).not.toContain(foreign.id);
    });

    it('busca por nombre, ordena por nombre y rechaza otro orden', async () => {
      const s = await scenario();
      await createBusiness(t.prisma, s.ownerUser.id, 'Bodega');
      await createBusiness(t.prisma, s.ownerUser.id, 'Almacén');

      const search = await s.owner.get('/api/business?search=bodE').expect(200);
      const sorted = await s.owner
        .get('/api/business?sortBy=name&order=asc')
        .expect(200);

      expect(
        (body(search).data as Body[]).map((b) => b.name as string),
      ).toEqual(['Bodega']);
      expect(
        (body(sorted).data as Body[]).map((b) => b.name as string),
      ).toEqual(['Almacén', 'Bodega', 'La Esquina']);
      await s.owner.get('/api/business?sortBy=ownerId').expect(400);
    });

    it('GET /business/:id: el miembro lo ve; el extraño 403, cerrado 400, inexistente 404', async () => {
      const s = await scenario();

      await s.admin.get(`/api/business/${s.business.id}`).expect(200);
      await s.stranger.get(`/api/business/${s.business.id}`).expect(403);
      await s.owner.get('/api/business/no-existe').expect(404);

      await close(s.business.id);
      await s.owner.get(`/api/business/${s.business.id}`).expect(400);
    });

    it('GET /business/closed: solo los del dueño, con la fecha de borrado y si se puede reabrir', async () => {
      const s = await scenario();
      const closedAt = new Date(Date.now() - MONTH);
      await close(s.business.id, closedAt);
      const old = await createBusiness(t.prisma, s.ownerUser.id, 'Viejo');
      await close(old.id, new Date(Date.now() - 7 * MONTH));

      const res = await s.owner.get('/api/business/closed').expect(200);
      const adminView = await s.admin.get('/api/business/closed').expect(200);

      const rows = res.body as Body[];
      expect(
        rows.map((b) => [b.id as string, b.canReactivate as boolean]),
      ).toEqual([
        [s.business.id, true],
        [old.id, false],
      ]);
      const expected = new Date(closedAt);
      expected.setUTCMonth(expected.getUTCMonth() + 6);
      expect(rows[0].dataDeletionScheduledAt).toBe(expected.toISOString());
      expect(adminView.body).toEqual([]);
    });
  });

  describe('PATCH /api/business/:id (editar)', () => {
    it('el dueño cambia nombre y dirección; la auditoría guarda lo anterior y lo nuevo', async () => {
      const s = await scenario();

      const res = await s.owner
        .patch(`/api/business/${s.business.id}`, {
          name: ' La Esquina de Rosa ',
          address: 'Calle 1 #2-3',
        })
        .expect(200);

      expect(body(res)).toMatchObject({
        name: 'La Esquina de Rosa',
        address: 'Calle 1 #2-3',
      });
      const [audit] = await t.prisma.auditLog.findMany({
        where: { entityId: s.business.id, action: 'BUSINESS_UPDATED' },
      });
      expect(audit.meta).toEqual({
        previousBusinessName: 'La Esquina',
        newBusinessName: 'La Esquina de Rosa',
        previousAddress: null,
        newAddress: 'Calle 1 #2-3',
      });
    });

    it('sin cambios responde 200 y no audita; una dirección vacía la borra', async () => {
      const s = await scenario();
      await t.prisma.business.update({
        where: { id: s.business.id },
        data: { address: 'Vieja' },
      });

      await s.owner
        .patch(`/api/business/${s.business.id}`, { name: 'La Esquina' })
        .expect(200);
      expect(await auditActions(s.business.id)).toEqual([]);

      const res = await s.owner
        .patch(`/api/business/${s.business.id}`, { address: '' })
        .expect(200);
      expect(body(res).address).toBeNull();
    });

    it.each([
      ['nombre en null', { name: null }],
      ['nombre vacío', { name: '  ' }],
      ['la moneda', { currency: 'COP' }],
      ['documentos legales', { acceptedLegalDocumentIds: [] }],
    ])('400 con %s', async (_label, data) => {
      const s = await scenario();
      await s.owner.patch(`/api/business/${s.business.id}`, data).expect(400);
    });

    it('la administradora recibe 403 y un negocio cerrado 400', async () => {
      const s = await scenario();
      await s.admin
        .patch(`/api/business/${s.business.id}`, { name: 'X' })
        .expect(403);

      await close(s.business.id);
      await s.owner
        .patch(`/api/business/${s.business.id}`, { name: 'X' })
        .expect(400);
    });
  });

  describe('PATCH /api/business/:id/inactivate (cerrar)', () => {
    it('con deudas por cobrar responde 400 y dice cuántas', async () => {
      const s = await scenario();
      const debtor = await createDebtor(t.prisma, s.business.id);
      const debt = (status: DebtStatus) =>
        createDebt(t.prisma, {
          businessId: s.business.id,
          debtorId: debtor.id,
          createdBy: s.ownerUser.id,
          amount: 10,
          status,
        });
      await debt(DebtStatus.OPEN);

      const one = await s.owner
        .patch(`/api/business/${s.business.id}/inactivate`)
        .expect(400);
      await debt(DebtStatus.PARTIAL);
      const two = await s.owner
        .patch(`/api/business/${s.business.id}/inactivate`)
        .expect(400);

      expect(body(one).message).toBe(
        'No puedes inactivar un negocio con deudas activas: queda 1 deuda por cobrar',
      );
      expect(body(two).message).toContain('quedan 2 deudas por cobrar');
    });

    it('sin deudas por cobrar cierra, cancela lo pendiente, lo audita y luego el negocio no se puede usar', async () => {
      const s = await scenario();
      const debtor = await createDebtor(t.prisma, s.business.id);
      await createDebt(t.prisma, {
        businessId: s.business.id,
        debtorId: debtor.id,
        createdBy: s.ownerUser.id,
        amount: 10,
        status: DebtStatus.CANCELLED,
      });
      const invitation = await createDebtorInvitation(t.prisma, {
        businessId: s.business.id,
        debtorId: debtor.id,
        createdById: s.ownerUser.id,
      });
      const transfer = await t.prisma.businessOwnershipTransfer.create({
        data: {
          businessId: s.business.id,
          fromUserId: s.ownerUser.id,
          toUserId: s.adminUser.id,
          expiresAt: new Date(Date.now() + MONTH),
        },
      });

      const res = await s.owner
        .patch(`/api/business/${s.business.id}/inactivate`)
        .expect(200);

      expect(body(res).dataDeletionScheduledAt).toEqual(expect.any(String));
      expect(body(res).message).toContain('Negocio inactivado correctamente');
      expect(
        (
          await t.prisma.invitation.findUniqueOrThrow({
            where: { id: invitation.id },
          })
        ).status,
      ).toBe(InvitationStatus.CANCELLED);
      expect(
        (
          await t.prisma.businessOwnershipTransfer.findUniqueOrThrow({
            where: { id: transfer.id },
          })
        ).status,
      ).toBe(OwnershipTransferStatus.CANCELLED);
      expect(await auditActions(s.business.id)).toEqual([
        'BUSINESS_DEACTIVATED',
      ]);

      await s.owner.get('/api/debtors').expect(400);
      await s.owner
        .patch(`/api/business/${s.business.id}/inactivate`)
        .expect(400);
    });

    it('la administradora recibe 403 y un negocio inexistente 404', async () => {
      const s = await scenario();
      await s.admin
        .patch(`/api/business/${s.business.id}/inactivate`)
        .expect(403);
      await s.owner.patch('/api/business/no-existe/inactivate').expect(404);
    });
  });

  describe('PATCH /api/business/:id/reactivate (reabrir)', () => {
    it('reabre con sus clientes, deudas y equipo, y lo audita', async () => {
      const s = await scenario();
      const debtor = await createDebtor(t.prisma, s.business.id);
      await close(s.business.id);

      await s.owner
        .patch(`/api/business/${s.business.id}/reactivate`)
        .expect(200);

      const list = await s.admin.get('/api/debtors').expect(200);
      expect(ids(list)).toEqual([debtor.id]);
      expect(await auditActions(s.business.id)).toEqual([
        'BUSINESS_REACTIVATED',
      ]);
    });

    it('activo responde 400, vencido el plazo 400 y la administradora 403', async () => {
      const s = await scenario();
      await s.owner
        .patch(`/api/business/${s.business.id}/reactivate`)
        .expect(400);

      await close(s.business.id, new Date(Date.now() - 7 * MONTH));
      const expired = await s.owner
        .patch(`/api/business/${s.business.id}/reactivate`)
        .expect(400);
      expect(body(expired).message).toBe(
        'Venció el plazo para reabrir este negocio: su información se va a eliminar',
      );
      await s.admin
        .patch(`/api/business/${s.business.id}/reactivate`)
        .expect(403);
    });

    it('reabrir cuenta para el tope de 10', async () => {
      const s = await scenario();
      await close(s.business.id);
      for (let i = 0; i < 10; i++) {
        await createBusiness(t.prisma, s.ownerUser.id, `Extra ${i}`);
      }

      await s.owner
        .patch(`/api/business/${s.business.id}/reactivate`)
        .expect(400);
    });
  });

  describe('GET /api/business/:id/export (descargar)', () => {
    it('el dueño descarga el Excel, también con el negocio cerrado, y queda registrado', async () => {
      const s = await scenario();
      await close(s.business.id);

      const res = await s.owner
        .get(`/api/business/${s.business.id}/export`)
        .buffer(true)
        .parse((r, done) => {
          const chunks: Buffer[] = [];
          r.on('data', (c: Buffer) => chunks.push(c));
          r.on('end', () => done(null, Buffer.concat(chunks)));
        })
        .expect(200);

      expect(res.headers['content-type']).toBe(
        'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      );
      // Un .xlsx es un ZIP: empieza por "PK".
      expect((res.body as Buffer).subarray(0, 2).toString()).toBe('PK');
      expect(await auditActions(s.business.id)).toEqual([
        'BUSINESS_DATA_EXPORTED',
      ]);
    });

    it('la administradora recibe 403', async () => {
      const s = await scenario();
      await s.admin.get(`/api/business/${s.business.id}/export`).expect(403);
    });
  });

  /**
   * Reversar un abono vuelve a abrir una deuda pagada. Si se cruza con el
   * cierre, no puede quedar un negocio cerrado con una deuda por cobrar.
   */
  describe('cerrar y reversar a la vez', () => {
    async function paidDebt(s: Awaited<ReturnType<typeof scenario>>) {
      const debtor = await createDebtor(t.prisma, s.business.id);
      const debt = await createDebt(t.prisma, {
        businessId: s.business.id,
        debtorId: debtor.id,
        createdBy: s.ownerUser.id,
        amount: 100,
        status: DebtStatus.PAID,
      });
      await t.prisma.debt.update({
        where: { id: debt.id },
        data: { balance: 0 },
      });
      const payment = await t.prisma.payment.create({
        data: {
          debtId: debt.id,
          businessId: s.business.id,
          amount: 100,
          type: PaymentType.PAYMENT,
          createdBy: s.ownerUser.id,
        },
      });
      return { debt, payment };
    }

    const closedWithOpenDebts = () =>
      t.prisma.debt.count({
        where: {
          status: { in: [DebtStatus.OPEN, DebtStatus.PARTIAL] },
          business: { inactivatedAt: { not: null } },
        },
      });

    it('al mismo tiempo: o se cierra o se reversa, nunca las dos', async () => {
      const s = await scenario();
      const { payment } = await paidDebt(s);

      await Promise.all([
        s.owner.patch(`/api/business/${s.business.id}/inactivate`),
        s.owner.post(`/api/payments/${payment.id}/reverse`),
      ]);

      expect(await closedWithOpenDebts()).toBe(0);
    });

    it('reversar espera a que termine de cerrarse el negocio y entonces se rechaza', async () => {
      const s = await scenario();
      const { debt, payment } = await paidDebt(s);
      let pending!: Promise<Response>;

      await t.prisma.$transaction(
        async (tx) => {
          await tx.$queryRaw`
            SELECT id FROM "Business" WHERE id = ${s.business.id} FOR UPDATE`;
          await tx.business.update({
            where: { id: s.business.id },
            data: { inactivatedAt: new Date() },
          });
          pending = s.owner
            .post(`/api/payments/${payment.id}/reverse`)
            .then((r) => r);
          await new Promise((r) => setTimeout(r, 500));
        },
        { timeout: 15_000 },
      );

      const res = await pending;
      expect(res.status).toBe(400);
      expect(body(res).message).toBe('El negocio se encuentra inactivado');
      expect(await debtState(t.prisma, debt.id)).toEqual({
        balance: '0.00',
        status: DebtStatus.PAID,
      });
    });

    it('reversar un pago global también espera al cierre', async () => {
      const s = await scenario();
      const { debt, payment } = await paidDebt(s);
      const group = await t.prisma.paymentGroup.create({
        data: {
          businessId: s.business.id,
          debtorId: debt.debtorId,
          totalAmount: 100,
          createdBy: s.ownerUser.id,
        },
      });
      await t.prisma.payment.update({
        where: { id: payment.id },
        data: { paymentGroupId: group.id },
      });
      let pending!: Promise<Response>;

      await t.prisma.$transaction(
        async (tx) => {
          await tx.$queryRaw`
            SELECT id FROM "Business" WHERE id = ${s.business.id} FOR UPDATE`;
          await tx.business.update({
            where: { id: s.business.id },
            data: { inactivatedAt: new Date() },
          });
          pending = s.owner
            .post(`/api/payments/global/reverse/${group.id}`)
            .then((r) => r);
          await new Promise((r) => setTimeout(r, 500));
        },
        { timeout: 15_000 },
      );

      expect((await pending).status).toBe(400);
      expect((await debtState(t.prisma, debt.id)).status).toBe(DebtStatus.PAID);
    });
  });
});
