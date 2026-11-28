import {
  BusinessUserRole,
  InvitationStatus,
  InvitationType,
} from '@prisma/client';
import { Response } from 'supertest';
import {
  addMember,
  createBusiness,
  createDebtor,
  createUser,
} from './db/factories';
import { asMember, createTestApp, resetDatabase, TestApp } from './db/test-app';

/**
 * Invitations por HTTP contra la base de pruebas (`appuntao_test`): invitar
 * clientes y empleados, listar, reenviar, cancelar, y del lado de la persona
 * invitada ver, aceptar (con el código) y rechazar. Ver docs/pruebas.md.
 */

type Body = Record<string, any>;
const body = (res: Response) => res.body as Body;
const { OWNER, ADMIN, CASHIER, VIEWER } = BusinessUserRole;
const DAY = 24 * 60 * 60 * 1000;

describe('Invitations (base real)', () => {
  let t: TestApp;

  beforeAll(async () => {
    t = await createTestApp();
  });

  afterAll(async () => {
    await t.close();
  });

  /**
   * Negocio con dueño, administradora, cajero y consultor; un cliente con
   * celular, y una persona registrada con ese celular y un correo.
   */
  async function scenario() {
    await resetDatabase(t.prisma);
    t.resetLimits();
    t.emails.length = 0;

    const ownerUser = await createUser(t.prisma, 'Dueño');
    const business = await createBusiness(t.prisma, ownerUser.id, 'La Esquina');
    const member = async (name: string, role: BusinessUserRole) => {
      const user = await createUser(t.prisma, name);
      await addMember(t.prisma, business.id, user.id, role);
      return user;
    };
    const adminUser = await member('Administradora', ADMIN);
    const cashierUser = await member('Cajero', CASHIER);
    const viewerUser = await member('Consultor', VIEWER);

    const debtor = await createDebtor(t.prisma, business.id, 'Rosa', {
      phone: '3001112233',
    });
    const rosa = await t.prisma.user.update({
      where: { id: (await createUser(t.prisma, 'Rosa')).id },
      data: { phone: '3001112233', email: 'rosa@test.appuntao' },
    });
    const intruder = await t.prisma.user.update({
      where: { id: (await createUser(t.prisma, 'Intrusa')).id },
      data: { phone: '3159990000' },
    });

    const as = async (user: { id: string }, businessId = business.id) =>
      asMember(t.app, await t.tokenFor(user), businessId);

    return {
      business,
      debtor,
      ownerUser,
      adminUser,
      rosa,
      intruder,
      as,
      owner: await as(ownerUser),
      admin: await as(adminUser),
      cashier: await as(cashierUser),
      viewer: await as(viewerUser),
      asRosa: await as(rosa),
      asIntruder: await as(intruder),
    };
  }

  type S = Awaited<ReturnType<typeof scenario>>;

  /** El cajero invita a la ficha de Rosa; devuelve la invitación creada. */
  const inviteDebtor = async (s: S, extra: object = {}) =>
    body(
      await s.cashier
        .post('/api/invitations', {
          type: InvitationType.DEBTOR,
          debtorId: s.debtor.id,
          ...extra,
        })
        .expect(201),
    ).invitation as Body;

  /** La dueña invita a Rosa (por correo) al equipo con un rol. */
  const inviteEmployee = async (
    s: S,
    role: BusinessUserRole = CASHIER,
    email = s.rosa.email,
  ) =>
    body(
      await s.owner
        .post('/api/invitations', {
          type: InvitationType.BUSINESS_USER,
          role,
          email,
        })
        .expect(201),
    ).invitation as Body;

  const statusOf = async (id: string) =>
    (await t.prisma.invitation.findUniqueOrThrow({ where: { id } })).status;

  describe('POST /api/invitations (invitar)', () => {
    it('el cajero invita a un cliente: va a su celular, con código, mensaje y enlace de WhatsApp', async () => {
      const s = await scenario();

      const res = await s.cashier
        .post('/api/invitations', {
          type: InvitationType.DEBTOR,
          debtorId: s.debtor.id,
        })
        .expect(201);

      const { emailSent, shareText, whatsappUrl } = body(res);
      const invitation = body(res).invitation as Body;
      expect(invitation).toMatchObject({
        type: InvitationType.DEBTOR,
        status: InvitationStatus.PENDING,
        phone: '3001112233',
        email: null,
        debtor: { id: s.debtor.id, name: 'Rosa' },
      });
      expect(invitation.code).toMatch(/^[ABCDEFGHJKMNPQRSTUVWXYZ2-9]{10}$/);
      expect(emailSent).toBe(false);
      expect(shareText).toContain(invitation.code);
      expect(whatsappUrl).toMatch(/^https:\/\/wa\.me\/573001112233\?text=/);
      expect(t.emails).toEqual([]);
      const expiresIn =
        new Date(invitation.expiresAt as string).getTime() - Date.now();
      expect(expiresIn).toBeGreaterThan(6.9 * DAY);
      expect(expiresIn).toBeLessThanOrEqual(7 * DAY);
    });

    it('la dueña invita a un empleado por correo: se envía el correo con el código', async () => {
      const s = await scenario();

      const res = await s.owner
        .post('/api/invitations', {
          type: InvitationType.BUSINESS_USER,
          role: ADMIN,
          email: '  ROSA@test.appuntao ',
          expiresInDays: 2,
        })
        .expect(201);

      expect(body(res)).toMatchObject({
        emailSent: true,
        whatsappUrl: null,
        invitation: { email: 'rosa@test.appuntao', role: ADMIN },
      });
      expect(t.emails).toEqual([
        {
          method: 'sendBusinessInvitation',
          args: [
            'rosa@test.appuntao',
            (body(res).invitation as Body).code,
            'La Esquina',
            ADMIN,
            2,
          ],
        },
      ]);
    });

    it('quién invita a quién: el cajero y el consultor no invitan al equipo; la administradora no invita administradores', async () => {
      const s = await scenario();
      const employee = (role: BusinessUserRole) => ({
        type: InvitationType.BUSINESS_USER,
        role,
        email: 'nuevo@test.appuntao',
      });

      await s.cashier.post('/api/invitations', employee(VIEWER)).expect(403);
      await s.viewer.post('/api/invitations', employee(VIEWER)).expect(403);
      const res = await s.admin
        .post('/api/invitations', employee(ADMIN))
        .expect(403);
      expect(body(res).message).toBe(
        'Solo el dueño puede invitar administradores',
      );
      await s.admin.post('/api/invitations', employee(CASHIER)).expect(201);
    });

    it.each([
      ['empleado sin rol', { type: 'BUSINESS_USER', email: 'a@b.co' }],
      [
        'empleado como OWNER',
        { type: 'BUSINESS_USER', role: OWNER, email: 'a@b.co' },
      ],
      [
        'empleado con debtorId',
        {
          type: 'BUSINESS_USER',
          role: CASHIER,
          email: 'a@b.co',
          debtorId: '00000000-0000-0000-0000-000000000000',
        },
      ],
      ['cliente sin debtorId', { type: 'DEBTOR', phone: '3001112233' }],
      ['sin a quién enviarla', { type: 'BUSINESS_USER', role: CASHIER }],
      [
        'un celular que no es de Colombia',
        { type: 'BUSINESS_USER', role: CASHIER, phone: '123' },
      ],
      [
        'más de 30 días',
        {
          type: 'BUSINESS_USER',
          role: CASHIER,
          email: 'a@b.co',
          expiresInDays: 31,
        },
      ],
    ])('400 con %s', async (_label, data) => {
      const s = await scenario();
      await s.owner.post('/api/invitations', data).expect(400);
    });

    it('un cliente de otro negocio 404, uno quitado 400 y uno ya vinculado 409', async () => {
      const s = await scenario();
      const other = await createBusiness(t.prisma, s.rosa.id, 'Otra');
      const foreign = await createDebtor(t.prisma, other.id, 'Ajeno', {
        phone: '3001112233',
      });
      const gone = await createDebtor(t.prisma, s.business.id, 'Quitado', {
        phone: '3002223344',
        inactivatedAt: new Date(),
      });
      const linked = await createDebtor(t.prisma, s.business.id, 'Vinculado', {
        phone: '3003334455',
        userId: s.intruder.id,
      });
      const invite = (debtorId: string) =>
        s.cashier.post('/api/invitations', {
          type: InvitationType.DEBTOR,
          debtorId,
        });

      await invite(foreign.id).expect(404);
      await invite(gone.id).expect(400);
      await invite(linked.id).expect(409);
    });

    it('a quien ya es del equipo responde 409', async () => {
      const s = await scenario();
      const admin = await t.prisma.user.findUniqueOrThrow({
        where: { id: s.adminUser.id },
      });

      await s.owner
        .post('/api/invitations', {
          type: InvitationType.BUSINESS_USER,
          role: CASHIER,
          email: admin.email,
        })
        .expect(409);
    });

    it('una pendiente para la misma persona responde 409 con su id; una vencida no cuenta', async () => {
      const s = await scenario();
      const first = await inviteDebtor(s);

      const res = await s.cashier
        .post('/api/invitations', {
          type: InvitationType.DEBTOR,
          debtorId: s.debtor.id,
        })
        .expect(409);
      expect(body(res)).toMatchObject({
        error: 'INVITATION_ALREADY_PENDING',
        invitationId: first.id as string,
      });

      await t.prisma.invitation.update({
        where: { id: first.id as string },
        data: { expiresAt: new Date(Date.now() - 1000) },
      });
      await inviteDebtor(s);
    });
  });

  describe('lado del negocio: listar, reenviar y cancelar', () => {
    it('el cajero solo ve las de clientes; la dueña ve todas y puede filtrar', async () => {
      const s = await scenario();
      const debtorInv = await inviteDebtor(s);
      const employeeInv = await inviteEmployee(s);

      const cashierView = await s.cashier.get('/api/invitations').expect(200);
      const ownerView = await s.owner.get('/api/invitations').expect(200);
      const filtered = await s.owner
        .get('/api/invitations?type=BUSINESS_USER')
        .expect(200);

      const ids = (res: Response) =>
        (body(res).data as Body[]).map((i) => i.id as string);
      expect(ids(cashierView)).toEqual([debtorInv.id]);
      expect(ids(ownerView).sort()).toEqual(
        [debtorInv.id, employeeInv.id].sort(),
      );
      expect(ids(filtered)).toEqual([employeeInv.id]);
      await s.viewer.get('/api/invitations').expect(403);
    });

    it('la ruta vieja con otro negocio en la ruta responde 403', async () => {
      const s = await scenario();
      const other = await createBusiness(t.prisma, s.ownerUser.id, 'Otra');

      await s.owner
        .get(`/api/invitations/business/${s.business.id}`)
        .expect(200);
      await s.owner.get(`/api/invitations/business/${other.id}`).expect(403);
    });

    it('reenviar revive una vencida con el mismo código y otros 7 días', async () => {
      const s = await scenario();
      const inv = await inviteEmployee(s);
      await t.prisma.invitation.update({
        where: { id: inv.id as string },
        data: { expiresAt: new Date(Date.now() - DAY) },
      });

      const res = await s.owner
        .post(`/api/invitations/${inv.id as string}/resend`)
        .expect(201);

      expect((body(res).invitation as Body).code).toBe(inv.code);
      expect(
        new Date((body(res).invitation as Body).expiresAt as string).getTime(),
      ).toBeGreaterThan(Date.now() + 6.9 * DAY);
      expect(t.emails.map((e) => e.method)).toEqual([
        'sendBusinessInvitation',
        'sendBusinessInvitation',
      ]);
    });

    it('cancelar: queda cancelada; reenviarla o cancelarla otra vez responde 409', async () => {
      const s = await scenario();
      const inv = await inviteDebtor(s);

      await s.cashier
        .delete(`/api/invitations/${inv.id as string}`)
        .expect(200);

      expect(await statusOf(inv.id as string)).toBe(InvitationStatus.CANCELLED);
      await s.cashier
        .post(`/api/invitations/${inv.id as string}/resend`)
        .expect(409);
      await s.cashier
        .delete(`/api/invitations/${inv.id as string}`)
        .expect(409);
    });

    it('la administradora no reenvía ni cancela una invitación de administrador; el cajero no toca las del equipo', async () => {
      const s = await scenario();
      const adminInv = await inviteEmployee(s, ADMIN);
      const cashierInv = await inviteEmployee(s, VIEWER, 'otra@test.appuntao');
      const id = (inv: Body) => inv.id as string;

      await s.admin.post(`/api/invitations/${id(adminInv)}/resend`).expect(403);
      await s.admin.delete(`/api/invitations/${id(adminInv)}`).expect(403);
      await s.cashier.delete(`/api/invitations/${id(cashierInv)}`).expect(403);
      await s.admin.delete(`/api/invitations/${id(cashierInv)}`).expect(200);
    });

    it('una invitación de otro negocio responde 404', async () => {
      const s = await scenario();
      const inv = await inviteDebtor(s);
      const other = await createBusiness(t.prisma, s.intruder.id, 'Otra');
      const otherOwner = await s.as(s.intruder, other.id);

      await otherOwner
        .delete(`/api/invitations/${inv.id as string}`)
        .expect(404);
      await otherOwner
        .post(`/api/invitations/${inv.id as string}/resend`)
        .expect(404);
      expect(await statusOf(inv.id as string)).toBe(InvitationStatus.PENDING);
    });
  });

  describe('lado de la persona invitada', () => {
    it('incoming: le aparecen las dirigidas a su celular o correo, sin el código', async () => {
      const s = await scenario();
      const debtorInv = await inviteDebtor(s);
      const employeeInv = await inviteEmployee(s);

      const res = await s.asRosa.get('/api/invitations/incoming').expect(200);
      const intruder = await s.asIntruder
        .get('/api/invitations/incoming')
        .expect(200);

      const rows = res.body as Body[];
      expect(rows.map((i) => i.id as string).sort()).toEqual(
        [debtorInv.id, employeeInv.id].sort(),
      );
      expect(rows[0]).not.toHaveProperty('code');
      expect(rows[0]).not.toHaveProperty('phone');
      expect(intruder.body).toEqual([]);
    });

    it('incoming no muestra las vencidas ni las de negocios cerrados', async () => {
      const s = await scenario();
      const inv = await inviteDebtor(s);
      await t.prisma.invitation.update({
        where: { id: inv.id as string },
        data: { expiresAt: new Date(Date.now() - 1000) },
      });
      await inviteEmployee(s);
      await t.prisma.business.update({
        where: { id: s.business.id },
        data: { inactivatedAt: new Date() },
      });

      const res = await s.asRosa.get('/api/invitations/incoming').expect(200);
      expect(res.body).toEqual([]);
    });

    it('ver por código: la persona invitada sí, otra cuenta 403, un código inventado 404', async () => {
      const s = await scenario();
      const inv = await inviteDebtor(s);
      const code = inv.code as string;

      const res = await s.asRosa
        .get(`/api/invitations/${code.toLowerCase()}`)
        .expect(200);
      expect(body(res)).toMatchObject({
        id: inv.id as string,
        business: { name: 'La Esquina' },
      });
      expect(body(res)).not.toHaveProperty('code');
      await s.asIntruder.get(`/api/invitations/${code}`).expect(403);
      await s.asRosa.get('/api/invitations/NOEXISTE22').expect(404);
    });

    it('aceptar por código una de cliente vincula la ficha y lo audita', async () => {
      const s = await scenario();
      const inv = await inviteDebtor(s);
      const code = inv.code as string;

      const res = await s.asRosa
        .post('/api/invitations/accept', {
          code: `${code.slice(0, 5)}-${code.slice(5).toLowerCase()}`,
        })
        .expect(201);

      expect(body(res).message).toBe(
        'Ahora puedes ver tus cuentas en La Esquina',
      );
      const debtor = await t.prisma.debtor.findUniqueOrThrow({
        where: { id: s.debtor.id },
      });
      expect(debtor.userId).toBe(s.rosa.id);
      expect(await statusOf(inv.id as string)).toBe(InvitationStatus.ACCEPTED);
      expect(
        (
          await t.prisma.auditLog.findMany({
            where: { entityId: inv.id as string },
            select: { action: true },
          })
        ).map((a) => a.action),
      ).toEqual(['INVITATION_CREATED', 'INVITATION_ACCEPTED']);
      await s.asRosa.get(`/api/debtors/me/${s.debtor.id}/debts`).expect(200);
    });

    it('aceptar una de empleado la deja en el equipo con ese rol', async () => {
      const s = await scenario();
      const inv = await inviteEmployee(s, VIEWER);

      const res = await s.asRosa
        .post(`/api/invitations/${inv.id as string}/accept`, {
          code: inv.code as string,
        })
        .expect(201);

      expect(body(res).message).toBe(
        'Te uniste a La Esquina como Solo lectura',
      );
      expect(
        await t.prisma.businessUser.findUniqueOrThrow({
          where: {
            businessId_userId: { businessId: s.business.id, userId: s.rosa.id },
          },
        }),
      ).toMatchObject({ role: VIEWER });
      await s.as(s.rosa).then((r) => r.get('/api/business-users').expect(200));
    });

    it('aceptar desde la lista exige el código de esa invitación', async () => {
      const s = await scenario();
      const inv = await inviteDebtor(s);
      const other = await inviteEmployee(s);

      const res = await s.asRosa
        .post(`/api/invitations/${inv.id as string}/accept`, {
          code: other.code as string,
        })
        .expect(400);

      expect(body(res).error).toBe('INVITATION_CODE_MISMATCH');
      expect(await statusOf(inv.id as string)).toBe(InvitationStatus.PENDING);
    });

    it('con el código de otra persona no se acepta: 403 y la ficha sigue sin vincular', async () => {
      const s = await scenario();
      const inv = await inviteDebtor(s);

      await s.asIntruder
        .post('/api/invitations/accept', { code: inv.code as string })
        .expect(403);

      expect(
        (
          await t.prisma.debtor.findUniqueOrThrow({
            where: { id: s.debtor.id },
          })
        ).userId,
      ).toBeNull();
    });

    it('aceptar dos veces responde 409; una vencida 400 y queda vencida', async () => {
      const s = await scenario();
      const inv = await inviteDebtor(s);
      const accept = () =>
        s.asRosa.post('/api/invitations/accept', { code: inv.code as string });

      await accept().expect(201);
      await accept().expect(409);

      const late = await inviteEmployee(s);
      await t.prisma.invitation.update({
        where: { id: late.id as string },
        data: { expiresAt: new Date(Date.now() - 1000) },
      });
      const res = await s.asRosa
        .post('/api/invitations/accept', { code: late.code as string })
        .expect(400);
      expect(body(res).message).toBe('La invitación venció');
      await new Promise((r) => setTimeout(r, 100));
      expect(await statusOf(late.id as string)).toBe(InvitationStatus.EXPIRED);
    });

    it('con el negocio cerrado no se acepta', async () => {
      const s = await scenario();
      const inv = await inviteEmployee(s);
      await t.prisma.business.update({
        where: { id: s.business.id },
        data: { inactivatedAt: new Date() },
      });

      const res = await s.asRosa
        .post('/api/invitations/accept', { code: inv.code as string })
        .expect(400);
      expect(body(res).message).toBe('El negocio ya no está activo');
    });

    it('si ya es cliente del negocio desde otra ficha, la segunda invitación no se acepta', async () => {
      const s = await scenario();
      await t.prisma.debtor.create({
        data: {
          businessId: s.business.id,
          name: 'Rosa vieja',
          userId: s.rosa.id,
        },
      });
      const inv = await inviteDebtor(s);

      await s.asRosa
        .post('/api/invitations/accept', { code: inv.code as string })
        .expect(409);

      expect(await statusOf(inv.id as string)).toBe(InvitationStatus.PENDING);
      expect(
        (
          await t.prisma.debtor.findUniqueOrThrow({
            where: { id: s.debtor.id },
          })
        ).userId,
      ).toBeNull();
    });

    it('rechazar: queda rechazada; otra cuenta no la puede rechazar', async () => {
      const s = await scenario();
      const inv = await inviteDebtor(s);

      await s.asIntruder
        .post(`/api/invitations/${inv.id as string}/reject`)
        .expect(403);
      await s.asRosa
        .post(`/api/invitations/${inv.id as string}/reject`)
        .expect(201);

      expect(await statusOf(inv.id as string)).toBe(InvitationStatus.REJECTED);
      await s.asRosa
        .post('/api/invitations/accept', { code: inv.code as string })
        .expect(409);
    });

    it('dos aceptaciones a la vez: solo una pasa', async () => {
      const s = await scenario();
      const inv = await inviteEmployee(s);
      const accept = () =>
        s.asRosa
          .post('/api/invitations/accept', { code: inv.code as string })
          .then((r) => r.status);

      const statuses = await Promise.all([accept(), accept(), accept()]);

      expect(statuses.filter((st) => st === 201)).toHaveLength(1);
      expect(
        await t.prisma.businessUser.count({
          where: { businessId: s.business.id, userId: s.rosa.id },
        }),
      ).toBe(1);
    });

    it('aceptar tiene límite: el intento 11 en un minuto responde 429', async () => {
      const s = await scenario();

      const statuses: number[] = [];
      for (let i = 0; i < 11; i++) {
        statuses.push(
          (
            await s.asRosa.post('/api/invitations/accept', {
              code: 'NOEXISTE22',
            })
          ).status,
        );
      }

      expect(statuses.slice(0, 10).every((st) => st === 404)).toBe(true);
      expect(statuses[10]).toBe(429);
    });
  });
});
