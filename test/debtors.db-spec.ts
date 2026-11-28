import {
  BusinessUserRole,
  DebtStatus,
  InvitationStatus,
  PaymentType,
} from '@prisma/client';
import { Response } from 'supertest';
import {
  addMember,
  createBusiness,
  createDebt,
  createDebtor,
  createDebtorInvitation,
  createUser,
} from './db/factories';
import { asMember, createTestApp, resetDatabase, TestApp } from './db/test-app';

/**
 * Debtors por HTTP contra la base de pruebas (`appuntao_test`): crear, listar
 * y buscar, resumen, detalle, editar, quitar (inactivar), desvincular y el
 * modo cliente. Ver docs/pruebas.md.
 */

type Body = Record<string, any>;
const body = (res: Response) => res.body as Body;
const ids = (res: Response) =>
  (body(res).data as Body[]).map((d) => d.id as string);

describe('Debtors (base real)', () => {
  let t: TestApp;

  beforeAll(async () => {
    t = await createTestApp();
  });

  afterAll(async () => {
    await t.close();
  });

  /**
   * Negocio con dueño, administrador, cajero y consultor; un cliente vinculado
   * a una cuenta, y un negocio ajeno con su propio cliente.
   */
  async function scenario() {
    await resetDatabase(t.prisma);
    const ownerUser = await createUser(t.prisma, 'Dueño');
    const adminUser = await createUser(t.prisma, 'Administrador');
    const cashierUser = await createUser(t.prisma, 'Cajero');
    const viewerUser = await createUser(t.prisma, 'Consultor');
    const clientUser = await createUser(t.prisma, 'Clienta');
    const business = await createBusiness(t.prisma, ownerUser.id);
    await addMember(
      t.prisma,
      business.id,
      adminUser.id,
      BusinessUserRole.ADMIN,
    );
    await addMember(
      t.prisma,
      business.id,
      cashierUser.id,
      BusinessUserRole.CASHIER,
    );
    await addMember(
      t.prisma,
      business.id,
      viewerUser.id,
      BusinessUserRole.VIEWER,
    );

    const debtor = await createDebtor(t.prisma, business.id, 'Rosa Pérez', {
      phone: '3001112233',
      documentType: 'CC',
      documentNumber: '1032876',
      userId: clientUser.id,
    });

    const otherOwnerUser = await createUser(t.prisma, 'Otro dueño');
    const otherBusiness = await createBusiness(
      t.prisma,
      otherOwnerUser.id,
      'Otra tienda',
    );
    const otherDebtor = await createDebtor(
      t.prisma,
      otherBusiness.id,
      'Ajeno',
      {
        phone: '3009998877',
      },
    );

    const as = async (user: { id: string }, businessId = business.id) =>
      asMember(t.app, await t.tokenFor(user), businessId);

    const debt = (
      debtorId: string,
      amount: number | string,
      extra: Partial<Parameters<typeof createDebt>[1]> = {},
    ) =>
      createDebt(t.prisma, {
        businessId: business.id,
        debtorId,
        createdBy: ownerUser.id,
        amount,
        ...extra,
      });

    return {
      business,
      otherBusiness,
      debtor,
      otherDebtor,
      ownerUser,
      clientUser,
      debt,
      as,
      owner: await as(ownerUser),
      admin: await as(adminUser),
      cashier: await as(cashierUser),
      viewer: await as(viewerUser),
      client: await as(clientUser),
      otherOwner: await as(otherOwnerUser, otherBusiness.id),
    };
  }

  const auditOf = (entityId: string) =>
    t.prisma.auditLog.findMany({
      where: { entityId },
      select: { action: true, meta: true },
      orderBy: { createdAt: 'asc' },
    });

  describe('POST /api/debtors (crear)', () => {
    it('el cajero crea: normaliza celular y documento, recorta el nombre y lo audita', async () => {
      const s = await scenario();

      const res = await s.cashier
        .post('/api/debtors', {
          name: '  Juan Gómez  ',
          phone: '+57 310 555 6677',
          documentType: 'CC',
          documentNumber: '1.234.567',
          notes: '  Vecino del 3  ',
        })
        .expect(201);

      expect(body(res)).toMatchObject({
        name: 'Juan Gómez',
        phone: '3105556677',
        documentNumber: '1234567',
        notes: 'Vecino del 3',
        businessId: s.business.id,
        userId: null,
        inactivatedAt: null,
      });
      expect(await auditOf(body(res).id as string)).toEqual([
        expect.objectContaining({ action: 'DEBTOR_CREATED' }),
      ]);
    });

    it('no vincula la ficha aunque el celular sea el de una cuenta registrada', async () => {
      const s = await scenario();
      await t.prisma.user.update({
        where: { id: s.clientUser.id },
        data: { phone: '3157778899' },
      });

      const res = await s.owner
        .post('/api/debtors', { name: 'Otra Rosa', phone: '3157778899' })
        .expect(201);

      expect(body(res).userId).toBeNull();
    });

    it('sin celular ni documento no choca con otras fichas que tampoco los tienen', async () => {
      const s = await scenario();
      await createDebtor(t.prisma, s.business.id, 'Sin datos 1');

      await s.owner.post('/api/debtors', { name: 'Sin datos 2' }).expect(201);
      await s.owner.post('/api/debtors', { name: 'Sin datos 3' }).expect(201);
    });

    it.each([
      ['celular', { phone: '300 111 2233' }, 'phone'],
      [
        'documento',
        { documentType: 'CC', documentNumber: '1032876' },
        'documentNumber',
      ],
    ])(
      'un %s repetido en el negocio responde 409 DEBTOR_DUPLICATE con el campo',
      async (_label, data, field) => {
        const s = await scenario();

        const res = await s.owner
          .post('/api/debtors', { name: 'Repetido', ...data })
          .expect(409);

        expect(body(res)).toMatchObject({
          error: 'DEBTOR_DUPLICATE',
          debtorId: s.debtor.id,
        });
        expect(Object.keys(body(res).errors as Body)).toEqual([field]);
      },
    );

    it('el mismo celular sí se puede en otro negocio y si la ficha anterior fue quitada', async () => {
      const s = await scenario();

      await s.otherOwner
        .post('/api/debtors', { name: 'Rosa', phone: '3001112233' })
        .expect(201);

      await t.prisma.debtor.update({
        where: { id: s.debtor.id },
        data: { inactivatedAt: new Date() },
      });
      await s.owner
        .post('/api/debtors', { name: 'Rosa', phone: '3001112233' })
        .expect(201);
    });

    it.each([
      ['sin nombre', {}],
      ['nombre de solo espacios', { name: '   ' }],
      ['nombre de 101 caracteres', { name: 'a'.repeat(101) }],
      ['notas de 501 caracteres', { name: 'Ana', notes: 'a'.repeat(501) }],
      ['celular que no es de Colombia', { name: 'Ana', phone: '12345' }],
      [
        'cédula con letras',
        { name: 'Ana', documentType: 'CC', documentNumber: '12AB45' },
      ],
      [
        'tipo de documento desconocido',
        { name: 'Ana', documentType: 'PASAPORTE' },
      ],
      ['userId en el body', { name: 'Ana', userId: 'x' }],
      ['businessId en el body', { name: 'Ana', businessId: 'x' }],
    ])('400 con %s', async (_label, data) => {
      const s = await scenario();
      await s.owner.post('/api/debtors', data).expect(400);
    });

    it('el consultor recibe 403 y quien no es miembro también', async () => {
      const s = await scenario();
      await s.viewer.post('/api/debtors', { name: 'Ana' }).expect(403);

      const stranger = await s.as(await createUser(t.prisma, 'Extraño'));
      await stranger.post('/api/debtors', { name: 'Ana' }).expect(403);
    });

    it('en un negocio cerrado responde 400', async () => {
      const s = await scenario();
      await t.prisma.business.update({
        where: { id: s.business.id },
        data: { inactivatedAt: new Date() },
      });

      const res = await s.owner
        .post('/api/debtors', { name: 'Ana' })
        .expect(400);
      expect(body(res).message).toBe('El negocio se encuentra inactivado');
    });
  });

  describe('GET /api/debtors (listar y buscar)', () => {
    it('solo fichas activas del negocio, con el saldo exacto de sus deudas abiertas', async () => {
      const s = await scenario();
      await s.debt(s.debtor.id, '0.10');
      await s.debt(s.debtor.id, '0.20', { status: DebtStatus.PARTIAL });
      await s.debt(s.debtor.id, 50, { status: DebtStatus.CANCELLED });
      const paid = await s.debt(s.debtor.id, 70, { status: DebtStatus.PAID });
      await t.prisma.debt.update({
        where: { id: paid.id },
        data: { balance: 0 },
      });
      const gone = await createDebtor(t.prisma, s.business.id, 'Quitado', {
        inactivatedAt: new Date(),
      });

      const res = await s.viewer.get('/api/debtors').expect(200);

      expect(ids(res)).toEqual([s.debtor.id]);
      expect(ids(res)).not.toContain(gone.id);
      expect(ids(res)).not.toContain(s.otherDebtor.id);
      const [row] = body(res).data as Body[];
      expect(row.totalBalance).toBe(0.3);
      expect(row.hasPendingDebt).toBe(true);
      expect(row).not.toHaveProperty('debts');
      // De la cuenta vinculada, solo el nombre.
      expect(row.user).toEqual({
        id: s.clientUser.id,
        firstName: s.clientUser.firstName,
        lastName: s.clientUser.lastName,
      });
      expect(body(res).meta).toMatchObject({ total: 1, page: 1, limit: 10 });
    });

    it('hasDebt=true trae solo a quienes deben y hasDebt=false solo a los que están al día', async () => {
      const s = await scenario();
      await s.debt(s.debtor.id, 100);
      const clear = await createDebtor(t.prisma, s.business.id, 'Al día');
      await s.debt(clear.id, 30, { status: DebtStatus.CANCELLED });

      const withDebt = await s.owner
        .get('/api/debtors?hasDebt=true')
        .expect(200);
      const upToDate = await s.owner
        .get('/api/debtors?hasDebt=false')
        .expect(200);

      expect(ids(withDebt)).toEqual([s.debtor.id]);
      expect(ids(upToDate)).toEqual([clear.id]);
    });

    it.each([
      ['el nombre sin distinguir mayúsculas', 'rOsA'],
      ['el celular con indicativo y espacios', '+57 300 111'],
      ['la cédula con puntos', '1.032.876'],
    ])('busca por %s', async (_label, search) => {
      const s = await scenario();
      await createDebtor(t.prisma, s.business.id, 'Pedro', {
        phone: '3205554433',
        documentNumber: '79111222',
      });

      const res = await s.owner
        .get(`/api/debtors?search=${encodeURIComponent(search)}`)
        .expect(200);

      expect(ids(res)).toEqual([s.debtor.id]);
    });

    it('ordena por nombre y pagina sin repetir', async () => {
      const s = await scenario();
      for (const name of ['Carlos', 'Ana', 'Beatriz']) {
        await createDebtor(t.prisma, s.business.id, name);
      }

      const page1 = await s.owner
        .get('/api/debtors?sortBy=name&order=asc&limit=2')
        .expect(200);
      const page2 = await s.owner
        .get('/api/debtors?sortBy=name&order=asc&limit=2&page=2')
        .expect(200);

      const names = [
        ...(body(page1).data as Body[]),
        ...(body(page2).data as Body[]),
      ].map((d) => d.name as string);
      expect(names).toEqual(['Ana', 'Beatriz', 'Carlos', 'Rosa Pérez']);
      expect(body(page1).meta).toMatchObject({ total: 4, totalPages: 2 });
    });

    it.each([
      'sortBy=password',
      'order=up',
      'limit=101',
      'page=0',
      'hasDebt=quizas',
    ])('400 con %s', async (query) => {
      const s = await scenario();
      await s.owner.get(`/api/debtors?${query}`).expect(400);
    });

    it('sin x-business-id responde 403', async () => {
      const s = await scenario();
      const token = await t.tokenFor(s.ownerUser);
      await asMember(t.app, token, '').get('/api/debtors').expect(403);
    });
  });

  describe('GET /api/debtors/summary', () => {
    it('totales y ranking por saldo, sin fichas quitadas ni de otros negocios', async () => {
      const s = await scenario();
      const big = await createDebtor(t.prisma, s.business.id, 'Debe mucho');
      const clear = await createDebtor(t.prisma, s.business.id, 'Al día');
      const gone = await createDebtor(t.prisma, s.business.id, 'Quitado', {
        inactivatedAt: new Date(),
      });
      await s.debt(s.debtor.id, '100.25');
      await s.debt(big.id, 300);
      await s.debt(big.id, 200);
      await s.debt(gone.id, 999);
      await createDebt(t.prisma, {
        businessId: s.otherBusiness.id,
        debtorId: s.otherDebtor.id,
        createdBy: s.ownerUser.id,
        amount: 5000,
      });

      const res = await s.viewer.get('/api/debtors/summary').expect(200);

      expect(body(res)).toMatchObject({
        totalBalance: 600.25,
        totalDebtors: 3,
        debtorsWithDebt: 2,
        debtorsClear: 1,
      });
      const top = body(res).topDebtors as Body[];
      expect(
        top.map((d) => [d.id as string, d.totalBalance as number]),
      ).toEqual([
        [big.id, 500],
        [s.debtor.id, 100.25],
      ]);
      expect(top.map((d) => d.id as string)).not.toContain(clear.id);
      expect(Object.keys(top[1].user as Body).sort()).toEqual([
        'firstName',
        'id',
        'lastName',
      ]);
    });

    it('top=1 recorta el ranking y top=0 solo da los totales', async () => {
      const s = await scenario();
      const big = await createDebtor(t.prisma, s.business.id, 'Debe mucho');
      await s.debt(s.debtor.id, 10);
      await s.debt(big.id, 20);

      const one = await s.owner.get('/api/debtors/summary?top=1').expect(200);
      const none = await s.owner.get('/api/debtors/summary?top=0').expect(200);

      expect(
        (body(one).topDebtors as Body[]).map((d) => d.id as string),
      ).toEqual([big.id]);
      expect(body(none)).toMatchObject({ totalBalance: 30, topDebtors: [] });
    });

    it.each(['top=51', 'top=-1', 'top=dos'])('400 con %s', async (query) => {
      const s = await scenario();
      await s.owner.get(`/api/debtors/summary?${query}`).expect(400);
    });
  });

  describe('GET /api/debtors/:id (detalle)', () => {
    it('trae todas las deudas con sus pagos, de la más nueva a la más vieja, y el saldo completo', async () => {
      const s = await scenario();
      const base = Date.now() - 60 * 60 * 1000;
      for (let i = 0; i < 12; i++) {
        await s.debt(s.debtor.id, 10, { createdAt: new Date(base + i * 1000) });
      }
      const [first] = await t.prisma.debt.findMany({
        where: { debtorId: s.debtor.id },
        orderBy: { createdAt: 'asc' },
        take: 1,
      });
      await t.prisma.payment.create({
        data: {
          debtId: first.id,
          businessId: s.business.id,
          amount: 4,
          type: PaymentType.PAYMENT,
          createdBy: s.ownerUser.id,
        },
      });
      await t.prisma.debt.update({
        where: { id: first.id },
        data: { balance: 6, status: DebtStatus.PARTIAL },
      });

      const res = await s.viewer.get(`/api/debtors/${s.debtor.id}`).expect(200);

      const debts = body(res).debts as Body[];
      expect(debts).toHaveLength(12);
      expect(debts.at(-1)!.id).toBe(first.id);
      expect(debts.at(-1)!.payments).toHaveLength(1);
      expect(body(res)).toMatchObject({
        totalBalance: 116,
        hasPendingDebt: true,
        business: { id: s.business.id, name: s.business.name },
      });
    });

    it('una ficha de otro negocio o quitada responde 404', async () => {
      const s = await scenario();
      await s.owner.get(`/api/debtors/${s.otherDebtor.id}`).expect(404);

      await t.prisma.debtor.update({
        where: { id: s.debtor.id },
        data: { inactivatedAt: new Date() },
      });
      await s.owner.get(`/api/debtors/${s.debtor.id}`).expect(404);
    });
  });

  describe('PATCH /api/debtors/:id (editar)', () => {
    it('el administrador edita y queda en auditoría el antes y el después', async () => {
      const s = await scenario();

      const res = await s.admin
        .patch(`/api/debtors/${s.debtor.id}`, {
          name: 'Rosa María Pérez',
          phone: '+57 301 222 3344',
        })
        .expect(200);

      expect(body(res)).toMatchObject({
        name: 'Rosa María Pérez',
        phone: '3012223344',
        documentNumber: '1032876',
      });
      const [audit] = await auditOf(s.debtor.id);
      expect(audit).toMatchObject({
        action: 'DEBTOR_UPDATED',
        meta: expect.objectContaining({
          previousName: 'Rosa Pérez',
          newName: 'Rosa María Pérez',
          previousPhone: '3001112233',
          newPhone: '3012223344',
        }) as unknown,
      });
    });

    it('el cajero y el consultor reciben 403', async () => {
      const s = await scenario();
      await s.cashier
        .patch(`/api/debtors/${s.debtor.id}`, { name: 'X' })
        .expect(403);
      await s.viewer
        .patch(`/api/debtors/${s.debtor.id}`, { name: 'X' })
        .expect(403);
    });

    it.each([
      ['nombre en null', { name: null }],
      ['nombre vacío', { name: '' }],
      ['userId', { userId: 'x' }],
    ])('400 con %s', async (_label, data) => {
      const s = await scenario();
      await s.owner.patch(`/api/debtors/${s.debtor.id}`, data).expect(400);
    });

    it('el celular o el documento de otra ficha activa responden 409; reenviar el propio no', async () => {
      const s = await scenario();
      const other = await createDebtor(t.prisma, s.business.id, 'Pedro', {
        phone: '3205554433',
        documentType: 'CC',
        documentNumber: '79111222',
      });

      await s.owner
        .patch(`/api/debtors/${s.debtor.id}`, { phone: '3205554433' })
        .expect(409);
      await s.owner
        .patch(`/api/debtors/${s.debtor.id}`, { documentNumber: '79.111.222' })
        .expect(409);
      await s.owner
        .patch(`/api/debtors/${s.debtor.id}`, {
          phone: '3001112233',
          documentNumber: '1032876',
        })
        .expect(200);

      // Si la otra se quita, ese celular ya queda libre.
      await t.prisma.debtor.update({
        where: { id: other.id },
        data: { inactivatedAt: new Date() },
      });
      await s.owner
        .patch(`/api/debtors/${s.debtor.id}`, { phone: '3205554433' })
        .expect(200);
    });

    it('valida la pareja tipo y número como queda guardada', async () => {
      const s = await scenario();

      // Cédula de 7 dígitos guardada: como NIT no sirve.
      const res = await s.owner
        .patch(`/api/debtors/${s.debtor.id}`, { documentType: 'NIT' })
        .expect(400);
      expect(body(res).errors).toHaveProperty('documentNumber');

      // Solo el número: se valida con el tipo guardado (CC).
      await s.owner
        .patch(`/api/debtors/${s.debtor.id}`, { documentNumber: '12345' })
        .expect(400);

      // Cambiar a extranjería normaliza el número guardado con la regla nueva.
      await s.owner
        .patch(`/api/debtors/${s.debtor.id}`, {
          documentType: 'FOREIGNER',
          documentNumber: 'ab-12 34',
        })
        .expect(200);
      const saved = await t.prisma.debtor.findUniqueOrThrow({
        where: { id: s.debtor.id },
      });
      expect(saved).toMatchObject({
        documentType: 'FOREIGNER',
        documentNumber: 'AB1234',
      });
    });

    it('una ficha de otro negocio o quitada responde 404', async () => {
      const s = await scenario();
      await s.owner
        .patch(`/api/debtors/${s.otherDebtor.id}`, { name: 'X' })
        .expect(404);

      await t.prisma.debtor.update({
        where: { id: s.debtor.id },
        data: { inactivatedAt: new Date() },
      });
      await s.owner
        .patch(`/api/debtors/${s.debtor.id}`, { name: 'X' })
        .expect(404);
    });
  });

  describe('PATCH /api/debtors/:id/inactivate (quitar)', () => {
    it('con saldo responde 400 y la ficha sigue igual', async () => {
      const s = await scenario();
      await s.debt(s.debtor.id, '0.01');

      await s.owner.patch(`/api/debtors/${s.debtor.id}/inactivate`).expect(400);

      const debtor = await t.prisma.debtor.findUniqueOrThrow({
        where: { id: s.debtor.id },
      });
      expect(debtor).toMatchObject({
        inactivatedAt: null,
        userId: s.clientUser.id,
      });
    });

    it('sin saldo la quita, suelta la cuenta, cancela solo las invitaciones pendientes y lo audita', async () => {
      const s = await scenario();
      const paid = await s.debt(s.debtor.id, 40, { status: DebtStatus.PAID });
      await t.prisma.debt.update({
        where: { id: paid.id },
        data: { balance: 0 },
      });
      await s.debt(s.debtor.id, 15, { status: DebtStatus.CANCELLED });
      const pending = await createDebtorInvitation(t.prisma, {
        businessId: s.business.id,
        debtorId: s.debtor.id,
        createdById: s.ownerUser.id,
      });
      const accepted = await createDebtorInvitation(t.prisma, {
        businessId: s.business.id,
        debtorId: s.debtor.id,
        createdById: s.ownerUser.id,
        status: InvitationStatus.ACCEPTED,
      });

      await s.admin.patch(`/api/debtors/${s.debtor.id}/inactivate`).expect(200);

      const debtor = await t.prisma.debtor.findUniqueOrThrow({
        where: { id: s.debtor.id },
      });
      expect(debtor.inactivatedAt).not.toBeNull();
      expect(debtor.userId).toBeNull();
      const invitations = await t.prisma.invitation.findMany({
        where: { id: { in: [pending.id, accepted.id] } },
        select: { id: true, status: true },
      });
      expect(invitations).toEqual(
        expect.arrayContaining([
          { id: pending.id, status: InvitationStatus.CANCELLED },
          { id: accepted.id, status: InvitationStatus.ACCEPTED },
        ]),
      );
      const [audit] = await auditOf(s.debtor.id);
      expect(audit).toMatchObject({
        action: 'DEBTOR_INACTIVATED',
        meta: expect.objectContaining({
          previousUserId: s.clientUser.id,
          cancelledInvitations: 1,
        }) as unknown,
      });
    });

    it('quitada ya no aparece en el listado, el resumen ni el modo cliente; la segunda vez responde 404', async () => {
      const s = await scenario();
      await s.owner.patch(`/api/debtors/${s.debtor.id}/inactivate`).expect(200);

      await s.owner.patch(`/api/debtors/${s.debtor.id}/inactivate`).expect(404);
      expect(ids(await s.owner.get('/api/debtors').expect(200))).toEqual([]);
      expect(
        body(await s.owner.get('/api/debtors/summary').expect(200)),
      ).toMatchObject({ totalDebtors: 0 });
      await s.client.get(`/api/debtors/me/${s.debtor.id}/debts`).expect(404);
    });

    it('el cajero recibe 403 y otro negocio 404', async () => {
      const s = await scenario();
      await s.cashier
        .patch(`/api/debtors/${s.debtor.id}/inactivate`)
        .expect(403);
      await s.owner
        .patch(`/api/debtors/${s.otherDebtor.id}/inactivate`)
        .expect(404);
    });
  });

  describe('desvincular', () => {
    it('el negocio desvincula: la ficha y sus deudas siguen, la cuenta deja de verla', async () => {
      const s = await scenario();
      const debt = await s.debt(s.debtor.id, 80);

      await s.owner.patch(`/api/debtors/${s.debtor.id}/unlink`).expect(200);

      const debtor = await t.prisma.debtor.findUniqueOrThrow({
        where: { id: s.debtor.id },
      });
      expect(debtor).toMatchObject({ userId: null, inactivatedAt: null });
      expect(
        await t.prisma.debt.findUniqueOrThrow({ where: { id: debt.id } }),
      ).toMatchObject({ status: DebtStatus.OPEN });
      await s.client.get(`/api/debtors/me/${s.debtor.id}/debts`).expect(404);
      const [audit] = await auditOf(s.debtor.id);
      expect(audit).toMatchObject({
        action: 'DEBTOR_UNLINKED',
        meta: { by: 'BUSINESS', previousUserId: s.clientUser.id },
      });

      await s.owner.patch(`/api/debtors/${s.debtor.id}/unlink`).expect(409);
    });

    it('el cajero recibe 403 y otro negocio 404', async () => {
      const s = await scenario();
      await s.cashier.patch(`/api/debtors/${s.debtor.id}/unlink`).expect(403);
      await s.owner
        .patch(`/api/debtors/${s.otherDebtor.id}/unlink`)
        .expect(404);
    });

    it('el cliente deja de ver la tienda; la segunda vez y desde otra cuenta responde 404', async () => {
      const s = await scenario();

      await s.client.delete(`/api/debtors/me/${s.debtor.id}/link`).expect(200);

      const debtor = await t.prisma.debtor.findUniqueOrThrow({
        where: { id: s.debtor.id },
      });
      expect(debtor.userId).toBeNull();
      const [audit] = await auditOf(s.debtor.id);
      expect(audit).toMatchObject({
        action: 'DEBTOR_UNLINKED',
        meta: { by: 'CLIENT' },
      });

      await s.client.delete(`/api/debtors/me/${s.debtor.id}/link`).expect(404);
      await s.owner
        .delete(`/api/debtors/me/${s.otherDebtor.id}/link`)
        .expect(404);
    });
  });

  describe('GET /api/debtors/me/:debtorId/debts (modo cliente)', () => {
    it('la cuenta vinculada ve todas sus deudas con sus pagos, de la más nueva a la más vieja', async () => {
      const s = await scenario();
      const older = await s.debt(s.debtor.id, 10, {
        createdAt: new Date(Date.now() - 60_000),
      });
      const newer = await s.debt(s.debtor.id, 20);

      const res = await s.client
        .get(`/api/debtors/me/${s.debtor.id}/debts`)
        .expect(200);

      expect((res.body as Body[]).map((d) => d.id as string)).toEqual([
        newer.id,
        older.id,
      ]);
      expect((res.body as Body[])[0]).toHaveProperty('payments');
    });

    it('otra cuenta, aunque sea el dueño del negocio, recibe 404', async () => {
      const s = await scenario();
      await s.owner.get(`/api/debtors/me/${s.debtor.id}/debts`).expect(404);
    });

    it('con el negocio cerrado responde 404', async () => {
      const s = await scenario();
      await t.prisma.business.update({
        where: { id: s.business.id },
        data: { inactivatedAt: new Date() },
      });
      await s.client.get(`/api/debtors/me/${s.debtor.id}/debts`).expect(404);
    });
  });

  describe('GET /api/debtors/me/all', () => {
    it('los clientes de todos los negocios activos donde trabaja, con el nombre del negocio', async () => {
      const s = await scenario();
      const second = await createBusiness(t.prisma, s.ownerUser.id, 'Segunda');
      const there = await createDebtor(t.prisma, second.id, 'De la segunda');
      const closed = await createBusiness(t.prisma, s.ownerUser.id, 'Cerrada');
      await createDebtor(t.prisma, closed.id, 'De la cerrada');
      await t.prisma.business.update({
        where: { id: closed.id },
        data: { inactivatedAt: new Date() },
      });
      await s.debt(s.debtor.id, 50);

      const res = await s.owner.get('/api/debtors/me/all').expect(200);

      expect(ids(res).sort()).toEqual([s.debtor.id, there.id].sort());
      const rosa = (body(res).data as Body[]).find(
        (d) => d.id === s.debtor.id,
      )!;
      expect(rosa).toMatchObject({
        totalBalance: 50,
        business: { id: s.business.id, name: s.business.name },
      });

      const owing = await s.owner
        .get('/api/debtors/me/all?hasDebt=true')
        .expect(200);
      expect(ids(owing)).toEqual([s.debtor.id]);
    });

    it('sin negocios responde una lista vacía', async () => {
      const s = await scenario();
      const res = await s.client.get('/api/debtors/me/all').expect(200);
      expect(body(res)).toEqual({
        data: [],
        meta: { total: 0, page: 1, limit: 10, totalPages: 0 },
      });
    });
  });

  /**
   * Fiar y quitar al mismo cliente a la vez. Ninguno de los dos órdenes puede
   * terminar en una ficha quitada con una deuda viva: esa deuda no se vería en
   * ninguna parte (ni listado, ni resumen, ni modo cliente).
   */
  describe('fiar y quitar a la vez', () => {
    const HOLD_MS = 500;
    const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

    const liveDebtsOnInactive = () =>
      t.prisma.debt.count({
        where: {
          status: { in: [DebtStatus.OPEN, DebtStatus.PARTIAL] },
          debtor: { inactivatedAt: { not: null } },
        },
      });

    it('al mismo tiempo: o se fía o se quita, nunca las dos', async () => {
      const s = await scenario();

      const [fiar, quitar] = await Promise.all([
        s.cashier.post('/api/debts', { debtorId: s.debtor.id, amount: 100 }),
        s.owner.patch(`/api/debtors/${s.debtor.id}/inactivate`),
      ]);

      if (quitar.status === 200) {
        expect(fiar.status).toBe(400);
      } else {
        expect(quitar.status).toBe(400);
        expect(fiar.status).toBe(201);
      }
      expect(await liveDebtsOnInactive()).toBe(0);
    });

    it('quitar espera a que termine de fiarse y entonces se rechaza', async () => {
      const s = await scenario();
      let pending!: Promise<Response>;

      // Fiar: deja la deuda creada sin confirmar.
      await t.prisma.$transaction(
        async (tx) => {
          await tx.$queryRaw`
            SELECT id FROM "Debtor"
            WHERE id = ${s.debtor.id} AND "inactivatedAt" IS NULL
            FOR SHARE`;
          await tx.debt.create({
            data: {
              businessId: s.business.id,
              debtorId: s.debtor.id,
              createdBy: s.ownerUser.id,
              amount: 100,
              balance: 100,
            },
          });
          pending = s.owner
            .patch(`/api/debtors/${s.debtor.id}/inactivate`)
            .then((res) => res);
          await sleep(HOLD_MS);
        },
        { timeout: 15_000 },
      );

      const res = await pending;
      expect(res.status).toBe(400);
      expect(await liveDebtsOnInactive()).toBe(0);
    });

    it('fiar espera a que termine de quitarse el cliente y entonces se rechaza', async () => {
      const s = await scenario();
      let pending!: Promise<Response>;

      // Quitar: deja la ficha inactiva sin confirmar.
      await t.prisma.$transaction(
        async (tx) => {
          await tx.$queryRaw`
            SELECT id FROM "Debtor" WHERE id = ${s.debtor.id} FOR UPDATE`;
          await tx.debtor.update({
            where: { id: s.debtor.id },
            data: { inactivatedAt: new Date(), userId: null },
          });
          pending = s.cashier
            .post('/api/debts', { debtorId: s.debtor.id, amount: 100 })
            .then((res) => res);
          await sleep(HOLD_MS);
        },
        { timeout: 15_000 },
      );

      const res = await pending;
      expect(res.status).toBe(400);
      expect(
        await t.prisma.debt.count({ where: { debtorId: s.debtor.id } }),
      ).toBe(0);
    });
  });
});
