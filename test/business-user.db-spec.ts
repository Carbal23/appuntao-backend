import {
  BusinessUserRole,
  OwnershipTransferStatus,
  Prisma,
} from '@prisma/client';
import { Response } from 'supertest';
import { addMember, createBusiness, createUser } from './db/factories';
import { asMember, createTestApp, resetDatabase, TestApp } from './db/test-app';

/**
 * Business-user por HTTP contra la base de pruebas (`appuntao_test`): listar
 * el equipo, cambiar el rol, sacar a alguien y salirse. Quién maneja a quién
 * está en team-rules.ts (y su unitaria). Ver docs/pruebas.md.
 */

type Body = Record<string, any>;
const body = (res: Response) => res.body as Body;

const { OWNER, ADMIN, CASHIER, VIEWER } = BusinessUserRole;

describe('Business-user (base real)', () => {
  let t: TestApp;

  beforeAll(async () => {
    t = await createTestApp();
  });

  afterAll(async () => {
    await t.close();
  });

  /** Negocio con dueño, dos administradores, cajero y consultor; y otro negocio. */
  async function scenario() {
    await resetDatabase(t.prisma);
    const ownerUser = await createUser(t.prisma, 'Dueño');
    const business = await createBusiness(t.prisma, ownerUser.id);

    const member = async (name: string, role: BusinessUserRole) => {
      const user = await createUser(t.prisma, name);
      const membership = await addMember(t.prisma, business.id, user.id, role);
      return { user, membership };
    };
    const admin = await member('Administradora', ADMIN);
    const admin2 = await member('Otro administrador', ADMIN);
    const cashier = await member('Cajero', CASHIER);
    const viewer = await member('Consultora', VIEWER);
    const ownerMembership = await t.prisma.businessUser.findUniqueOrThrow({
      where: {
        businessId_userId: { businessId: business.id, userId: ownerUser.id },
      },
    });

    const otherOwnerUser = await createUser(t.prisma, 'Otro dueño');
    const otherBusiness = await createBusiness(
      t.prisma,
      otherOwnerUser.id,
      'Otra tienda',
    );
    const otherMembership = await addMember(
      t.prisma,
      otherBusiness.id,
      (await createUser(t.prisma, 'Cajero ajeno')).id,
      CASHIER,
    );

    const as = async (user: { id: string }, businessId = business.id) =>
      asMember(t.app, await t.tokenFor(user), businessId);

    return {
      business,
      otherBusiness,
      ownerUser,
      ownerMembership,
      otherMembership,
      admin,
      admin2,
      cashier,
      viewer,
      as,
      owner: await as(ownerUser),
      asAdmin: await as(admin.user),
      asCashier: await as(cashier.user),
      asViewer: await as(viewer.user),
      otherOwner: await as(otherOwnerUser, otherBusiness.id),
    };
  }

  const roleOf = async (membershipId: string) =>
    (
      await t.prisma.businessUser.findUnique({
        where: { id: membershipId },
        select: { role: true },
      })
    )?.role ?? null;

  const auditOf = (entityId: string) =>
    t.prisma.auditLog.findMany({
      where: { entityId },
      select: { action: true, userId: true, meta: true },
    });

  /** Transferencia del negocio pendiente hacia un miembro. */
  const pendingTransfer = (
    businessId: string,
    fromUserId: string,
    toUserId: string,
  ) =>
    t.prisma.businessOwnershipTransfer.create({
      data: {
        businessId,
        fromUserId,
        toUserId,
        expiresAt: new Date(Date.now() + 24 * 60 * 60 * 1000),
      },
    });

  const transferStatus = async (id: string) =>
    (
      await t.prisma.businessOwnershipTransfer.findUniqueOrThrow({
        where: { id },
      })
    ).status;

  describe('GET /api/business-users (listar el equipo)', () => {
    it('cualquier miembro ve el equipo de su negocio, con nombre, correo y celular', async () => {
      const s = await scenario();

      const res = await s.asViewer.get('/api/business-users').expect(200);

      const rows = body(res).data as Body[];
      expect(rows.map((r) => r.id as string).sort()).toEqual(
        [
          s.ownerMembership.id,
          s.admin.membership.id,
          s.admin2.membership.id,
          s.cashier.membership.id,
          s.viewer.membership.id,
        ].sort(),
      );
      expect(rows.map((r) => r.id as string)).not.toContain(
        s.otherMembership.id,
      );
      expect(Object.keys(rows[0].user as Body).sort()).toEqual([
        'email',
        'firstName',
        'id',
        'lastName',
        'phone',
      ]);
      expect(body(res).meta).toMatchObject({ total: 5, page: 1, limit: 10 });
    });

    it('busca por nombre o correo sin distinguir mayúsculas', async () => {
      const s = await scenario();

      const byName = await s.owner
        .get('/api/business-users?search=CAJERO')
        .expect(200);
      const byEmail = await s.owner
        .get(`/api/business-users?search=${s.viewer.user.email!.toUpperCase()}`)
        .expect(200);

      expect((body(byName).data as Body[]).map((r) => r.id as string)).toEqual([
        s.cashier.membership.id,
      ]);
      expect((body(byEmail).data as Body[]).map((r) => r.id as string)).toEqual(
        [s.viewer.membership.id],
      );
    });

    it('con la misma fecha de entrada, las páginas no repiten ni saltan a nadie', async () => {
      const s = await scenario();
      await t.prisma.businessUser.updateMany({
        where: { businessId: s.business.id },
        data: { createdAt: new Date('2026-01-01T00:00:00Z') },
      });

      const seen: string[] = [];
      for (const page of [1, 2, 3]) {
        const res = await s.owner
          .get(`/api/business-users?limit=2&page=${page}`)
          .expect(200);
        seen.push(...(body(res).data as Body[]).map((r) => r.id as string));
      }

      expect(seen).toHaveLength(5);
      expect(new Set(seen).size).toBe(5);
    });

    it('ordena por rol según el orden del enum en la base (el dueño queda de último)', async () => {
      const s = await scenario();

      const res = await s.owner
        .get('/api/business-users?sortBy=role&order=asc')
        .expect(200);

      // OWNER se agregó al enum en una migración posterior (ADD VALUE), así
      // que en Postgres va después de VIEWER, aunque schema.prisma lo liste
      // primero. La app no usa este orden. Ver docs/modulos/business-user.md.
      expect((body(res).data as Body[]).map((r) => r.role as string)).toEqual([
        ADMIN,
        ADMIN,
        CASHIER,
        VIEWER,
        OWNER,
      ]);
    });

    it.each(['sortBy=email', 'order=up', 'limit=0', 'limit=101'])(
      '400 con %s',
      async (query) => {
        const s = await scenario();
        await s.owner.get(`/api/business-users?${query}`).expect(400);
      },
    );

    it('quien no es miembro recibe 403', async () => {
      const s = await scenario();
      const stranger = await s.as(await createUser(t.prisma, 'Extraño'));
      await stranger.get('/api/business-users').expect(403);
    });
  });

  describe('PATCH /api/business-users/:id (cambiar el rol)', () => {
    it('el dueño nombra administrador a un cajero y queda auditado', async () => {
      const s = await scenario();

      const res = await s.owner
        .patch(`/api/business-users/${s.cashier.membership.id}`, {
          role: ADMIN,
        })
        .expect(200);

      expect(body(res)).toMatchObject({ role: ADMIN });
      expect(await auditOf(s.cashier.membership.id)).toEqual([
        {
          action: 'BUSINESS_USER_ROLE_UPDATED',
          userId: s.ownerUser.id,
          meta: {
            userId: s.cashier.user.id,
            businessId: s.business.id,
            previousRole: CASHIER,
            newRole: ADMIN,
          },
        },
      ]);
    });

    it('el administrador pasa un cajero a solo lectura', async () => {
      const s = await scenario();

      await s.asAdmin
        .patch(`/api/business-users/${s.cashier.membership.id}`, {
          role: VIEWER,
        })
        .expect(200);

      expect(await roleOf(s.cashier.membership.id)).toBe(VIEWER);
    });

    it('el administrador no nombra administradores ni toca a otro administrador', async () => {
      const s = await scenario();

      const promote = await s.asAdmin
        .patch(`/api/business-users/${s.cashier.membership.id}`, {
          role: ADMIN,
        })
        .expect(403);
      const demote = await s.asAdmin
        .patch(`/api/business-users/${s.admin2.membership.id}`, {
          role: CASHIER,
        })
        .expect(403);

      expect(body(promote).message).toBe(
        'Solo el dueño puede nombrar administradores',
      );
      expect(body(demote).message).toBe(
        'Solo el dueño puede manejar a los administradores',
      );
      expect(await roleOf(s.cashier.membership.id)).toBe(CASHIER);
      expect(await roleOf(s.admin2.membership.id)).toBe(ADMIN);
    });

    it('nadie le cambia el rol al dueño ni se cambia el propio', async () => {
      const s = await scenario();

      const toOwner = await s.asAdmin
        .patch(`/api/business-users/${s.ownerMembership.id}`, { role: VIEWER })
        .expect(403);
      const own = await s.owner
        .patch(`/api/business-users/${s.ownerMembership.id}`, { role: ADMIN })
        .expect(403);
      const self = await s.asAdmin
        .patch(`/api/business-users/${s.admin.membership.id}`, {
          role: CASHIER,
        })
        .expect(403);

      expect(body(toOwner).message).toBe(
        'No puedes cambiarle el rol al dueño del negocio',
      );
      expect(body(own).message).toBe(
        'No puedes cambiarle el rol al dueño del negocio',
      );
      expect(body(self).message).toBe('No puedes modificar tu propio rol');
      expect(await roleOf(s.ownerMembership.id)).toBe(OWNER);
    });

    it.each([
      ['OWNER', { role: OWNER }],
      ['un rol que no existe', { role: 'JEFE' }],
      ['sin rol', {}],
      ['otros campos', { role: VIEWER, userId: 'x' }],
    ])('400 con %s', async (_label, data) => {
      const s = await scenario();
      await s.owner
        .patch(`/api/business-users/${s.cashier.membership.id}`, data)
        .expect(400);
      expect(await roleOf(s.cashier.membership.id)).toBe(CASHIER);
    });

    it('el mismo rol responde 200 y no se audita', async () => {
      const s = await scenario();

      await s.owner
        .patch(`/api/business-users/${s.cashier.membership.id}`, {
          role: CASHIER,
        })
        .expect(200);

      expect(await auditOf(s.cashier.membership.id)).toEqual([]);
    });

    it('el cajero y el consultor reciben 403', async () => {
      const s = await scenario();
      await s.asCashier
        .patch(`/api/business-users/${s.viewer.membership.id}`, {
          role: CASHIER,
        })
        .expect(403);
      await s.asViewer
        .patch(`/api/business-users/${s.cashier.membership.id}`, {
          role: VIEWER,
        })
        .expect(403);
    });

    it('una membresía de otro negocio o inexistente responde 404 y no cambia', async () => {
      const s = await scenario();

      await s.owner
        .patch(`/api/business-users/${s.otherMembership.id}`, { role: VIEWER })
        .expect(404);
      await s.owner
        .patch('/api/business-users/no-existe', { role: VIEWER })
        .expect(404);

      expect(await roleOf(s.otherMembership.id)).toBe(CASHIER);
    });

    it('el administrador que bajan a cajero pierde sus permisos en la siguiente petición', async () => {
      const s = await scenario();

      await s.owner
        .patch(`/api/business-users/${s.admin.membership.id}`, {
          role: CASHIER,
        })
        .expect(200);

      await s.asAdmin
        .patch(`/api/business-users/${s.viewer.membership.id}`, {
          role: CASHIER,
        })
        .expect(403);
    });
  });

  describe('DELETE /api/business-users/:id (sacar)', () => {
    it('el dueño saca a un administrador: pierde el acceso, se audita y se cancela su transferencia pendiente', async () => {
      const s = await scenario();
      const transfer = await pendingTransfer(
        s.business.id,
        s.ownerUser.id,
        s.admin.user.id,
      );

      await s.owner
        .delete(`/api/business-users/${s.admin.membership.id}`)
        .expect(200);

      expect(await roleOf(s.admin.membership.id)).toBeNull();
      await s.asAdmin.get('/api/business-users').expect(403);
      expect(await transferStatus(transfer.id)).toBe(
        OwnershipTransferStatus.CANCELLED,
      );
      expect(await auditOf(s.admin.membership.id)).toEqual([
        expect.objectContaining({
          action: 'BUSINESS_USER_REMOVED',
          meta: {
            userId: s.admin.user.id,
            businessId: s.business.id,
            role: ADMIN,
          },
        }),
      ]);
    });

    it('el administrador saca a un consultor, pero no a otro administrador ni al dueño', async () => {
      const s = await scenario();

      await s.asAdmin
        .delete(`/api/business-users/${s.viewer.membership.id}`)
        .expect(200);
      await s.asAdmin
        .delete(`/api/business-users/${s.admin2.membership.id}`)
        .expect(403);
      const owner = await s.asAdmin
        .delete(`/api/business-users/${s.ownerMembership.id}`)
        .expect(403);

      expect(body(owner).message).toBe('No puedes sacar al dueño del negocio');
      expect(await roleOf(s.admin2.membership.id)).toBe(ADMIN);
      expect(await roleOf(s.ownerMembership.id)).toBe(OWNER);
    });

    it('nadie se saca a sí mismo por aquí: tiene que usar "Salir del negocio"', async () => {
      const s = await scenario();

      const res = await s.asAdmin
        .delete(`/api/business-users/${s.admin.membership.id}`)
        .expect(403);

      expect(body(res).message).toBe(
        'Para salirte del negocio usa "Salir del negocio"',
      );
    });

    it('el cajero recibe 403 y una membresía de otro negocio 404', async () => {
      const s = await scenario();
      await s.asCashier
        .delete(`/api/business-users/${s.viewer.membership.id}`)
        .expect(403);
      await s.owner
        .delete(`/api/business-users/${s.otherMembership.id}`)
        .expect(404);
      expect(await roleOf(s.otherMembership.id)).toBe(CASHIER);
    });
  });

  describe('DELETE /api/business-users/me (salir del negocio)', () => {
    it('el cajero se sale: pierde el acceso, se audita y solo se cancela su transferencia de este negocio', async () => {
      const s = await scenario();
      const here = await pendingTransfer(
        s.business.id,
        s.ownerUser.id,
        s.cashier.user.id,
      );
      // En el otro negocio también es miembro y tiene una transferencia.
      const otherOwnerId = (
        await t.prisma.business.findUniqueOrThrow({
          where: { id: s.otherBusiness.id },
        })
      ).ownerId;
      await addMember(t.prisma, s.otherBusiness.id, s.cashier.user.id, CASHIER);
      const there = await pendingTransfer(
        s.otherBusiness.id,
        otherOwnerId,
        s.cashier.user.id,
      );

      const res = await s.asCashier
        .delete('/api/business-users/me')
        .expect(200);

      expect(body(res).message).toBe('Saliste del negocio');
      expect(await roleOf(s.cashier.membership.id)).toBeNull();
      expect(await transferStatus(here.id)).toBe(
        OwnershipTransferStatus.CANCELLED,
      );
      expect(await transferStatus(there.id)).toBe(
        OwnershipTransferStatus.PENDING,
      );
      expect(await auditOf(s.cashier.membership.id)).toEqual([
        expect.objectContaining({
          action: 'BUSINESS_USER_LEFT',
          userId: s.cashier.user.id,
        }),
      ]);

      await s.asCashier.delete('/api/business-users/me').expect(403);
    });

    it('el dueño no se puede salir', async () => {
      const s = await scenario();

      const res = await s.owner.delete('/api/business-users/me').expect(400);

      expect(body(res).message).toBe(
        'Eres el dueño: transfiere el negocio antes de salirte',
      );
      expect(await roleOf(s.ownerMembership.id)).toBe(OWNER);
    });
  });

  /**
   * Mientras se acepta una transferencia (que bloquea el negocio con FOR
   * UPDATE, cambia el dueño y pasa al anterior a administrador), el dueño
   * anterior intenta tocar el equipo. Tiene que esperar y decidir con el
   * dueño y los roles nuevos.
   */
  describe('bloqueos con una transferencia en curso', () => {
    const HOLD_MS = 500;
    const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

    /** Hace lo mismo que aceptar la transferencia, sin confirmar. */
    const acceptTransferAndHold = async (
      s: Awaited<ReturnType<typeof scenario>>,
      toUser: { id: string },
      whileHeld: () => Promise<Response>,
    ) => {
      let pending!: Promise<Response>;
      await t.prisma.$transaction(
        async (tx: Prisma.TransactionClient) => {
          await tx.$queryRaw`
            SELECT id FROM "Business" WHERE id = ${s.business.id} FOR UPDATE`;
          await tx.business.update({
            where: { id: s.business.id },
            data: { ownerId: toUser.id },
          });
          await tx.businessUser.update({
            where: {
              businessId_userId: {
                businessId: s.business.id,
                userId: toUser.id,
              },
            },
            data: { role: OWNER },
          });
          await tx.businessUser.update({
            where: { id: s.ownerMembership.id },
            data: { role: ADMIN },
          });
          pending = whileHeld();
          await sleep(HOLD_MS);
        },
        { timeout: 15_000 },
      );
      return pending;
    };

    it('el dueño anterior no saca al que está recibiendo el negocio', async () => {
      const s = await scenario();

      const res = await acceptTransferAndHold(s, s.cashier.user, () =>
        s.owner
          .delete(`/api/business-users/${s.cashier.membership.id}`)
          .then((r) => r),
      );

      expect(res.status).toBe(403);
      expect(body(res).message).toBe('No puedes sacar al dueño del negocio');
      expect(await roleOf(s.cashier.membership.id)).toBe(OWNER);
    });

    it('el dueño anterior, ya administrador, no baja a otro administrador', async () => {
      const s = await scenario();

      const res = await acceptTransferAndHold(s, s.cashier.user, () =>
        s.owner
          .patch(`/api/business-users/${s.admin.membership.id}`, {
            role: VIEWER,
          })
          .then((r) => r),
      );

      expect(res.status).toBe(403);
      expect(await roleOf(s.admin.membership.id)).toBe(ADMIN);
    });
  });
});
