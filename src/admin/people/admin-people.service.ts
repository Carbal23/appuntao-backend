import { Injectable, NotFoundException } from '@nestjs/common';
import {
  AdminAction,
  AuthLogEvent,
  Prisma,
  RefreshTokenAudience,
  User,
} from '@prisma/client';
import { AccountLifecycleService } from 'src/account-lifecycle/account-lifecycle.service';
import type { RequestContext } from 'src/auth-log/auth-log.types';
import {
  normalizeEmail,
  normalizePhone,
} from 'src/common/validation/contact.validators';
import { userIdentifierConditions } from 'src/common/validation/user-identifier';
import { paginate } from 'src/common/pagination/utils/paginate.util';
import { PrismaService } from 'src/prisma/prisma.service';
import { AdminAuditService } from '../audit/admin-audit.service';
import {
  AdminPageQueryDto,
  AuthEventsQueryDto,
  PersonStateCode,
  SearchMatch,
} from './dto/admin-people.dto';

const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Tope de resultados de una búsqueda: el backoffice no sirve para recorrer la base. */
const SEARCH_LIMIT = 10;

/** Lo que se muestra de una persona. Nunca la contraseña. */
const personSelect = {
  id: true,
  firstName: true,
  lastName: true,
  email: true,
  emailVerifiedAt: true,
  phone: true,
  documentType: true,
  documentNumber: true,
  role: true,
  createdAt: true,
  updatedAt: true,
  inactivatedAt: true,
  inactivatedBy: true,
  deletionRequestedAt: true,
  deletionScheduledAt: true,
  anonymizedAt: true,
} satisfies Prisma.UserSelect;

type Person = Prisma.UserGetPayload<{ select: typeof personSelect }>;

type Actor = { id: string };

/**
 * Personas en el backoffice: buscar, ver la ficha, los eventos de seguridad y
 * el historial de lo que hicieron los ADMIN. Toda consulta de datos personales
 * queda en `AdminAuditLog` antes de responder.
 */
@Injectable()
export class AdminPeopleService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AdminAuditService,
    private readonly accountLifecycle: AccountLifecycleService,
  ) {}

  /**
   * Coincidencia exacta por id, correo, celular o documento, normalizados
   * como en el login. Un mismo número puede ser el celular de una persona y
   * el documento de otra: salen las dos.
   */
  async search(q: string, actor: Actor, context?: RequestContext) {
    const value = q.trim();
    const where: Prisma.UserWhereInput = UUID_PATTERN.test(value)
      ? { id: value.toLowerCase() }
      : { OR: userIdentifierConditions(value) };

    const people = await this.prisma.user.findMany({
      where,
      select: personSelect,
      orderBy: { createdAt: 'asc' },
      take: SEARCH_LIMIT,
    });

    await this.audit.record({
      action: AdminAction.USER_SEARCHED,
      adminId: actor.id,
      targetUserId: people.length === 1 ? people[0].id : null,
      meta: { query: value, resultIds: people.map((p) => p.id) },
      context,
    });

    return people.map((person) => ({
      id: person.id,
      firstName: person.firstName,
      lastName: person.lastName,
      email: person.email,
      phone: person.phone,
      documentType: person.documentType,
      documentNumber: person.documentNumber,
      role: person.role,
      state: this.stateCode(person),
      matchedBy: this.matchedBy(person, value),
    }));
  }

  async detail(id: string, actor: Actor, context?: RequestContext) {
    const person = await this.requirePerson(id);

    const [
      lastLogin,
      owned,
      memberships,
      clientOf,
      sessions,
      consents,
      dataRequests,
    ] = await Promise.all([
      this.prisma.authLog.findFirst({
        where: { userId: id, event: AuthLogEvent.LOGIN_SUCCESS },
        orderBy: { createdAt: 'desc' },
        select: { createdAt: true, ipAddress: true, deviceName: true },
      }),
      this.prisma.business.findMany({
        where: { ownerId: id },
        orderBy: { createdAt: 'asc' },
        select: {
          id: true,
          name: true,
          createdAt: true,
          inactivatedAt: true,
          _count: { select: { businessUsers: true, debtors: true } },
        },
      }),
      this.prisma.businessUser.findMany({
        where: { userId: id, business: { ownerId: { not: id } } },
        orderBy: { createdAt: 'asc' },
        select: {
          role: true,
          createdAt: true,
          business: { select: { id: true, name: true, inactivatedAt: true } },
        },
      }),
      this.prisma.debtor.findMany({
        where: { userId: id },
        orderBy: { createdAt: 'asc' },
        select: {
          inactivatedAt: true,
          business: { select: { id: true, name: true, inactivatedAt: true } },
        },
      }),
      this.prisma.refreshToken.findMany({
        where: { userId: id, rotatedAt: null, expiresAt: { gt: new Date() } },
        orderBy: { createdAt: 'desc' },
        select: {
          familyId: true,
          audience: true,
          deviceId: true,
          deviceName: true,
          createdAt: true,
          expiresAt: true,
        },
      }),
      this.prisma.userConsent.findMany({
        where: { userId: id },
        orderBy: { acceptedAt: 'desc' },
        select: {
          acceptedAt: true,
          revokedAt: true,
          document: { select: { type: true, version: true } },
        },
      }),
      this.prisma.dataRequest.findMany({
        where: { userId: id },
        orderBy: { createdAt: 'desc' },
        select: {
          id: true,
          number: true,
          type: true,
          status: true,
          dueAt: true,
          createdAt: true,
        },
      }),
    ]);

    await this.audit.record({
      action: AdminAction.USER_VIEWED,
      adminId: actor.id,
      targetUserId: id,
      context,
    });

    return {
      user: {
        id: person.id,
        firstName: person.firstName,
        lastName: person.lastName,
        role: person.role,
        email: person.email,
        emailVerifiedAt: person.emailVerifiedAt,
        phone: person.phone,
        documentType: person.documentType,
        documentNumber: person.documentNumber,
        createdAt: person.createdAt,
        updatedAt: person.updatedAt,
      },
      state: {
        code: this.stateCode(person),
        inactivatedAt: person.inactivatedAt,
        inactivatedBy: person.inactivatedBy,
        deletionRequestedAt: person.deletionRequestedAt,
        deletionScheduledAt: person.deletionScheduledAt,
        anonymizedAt: person.anonymizedAt,
      },
      lastLogin: lastLogin && {
        at: lastLogin.createdAt,
        ipAddress: lastLogin.ipAddress,
        deviceName: lastLogin.deviceName,
      },
      businesses: {
        owned: owned.map((business) => ({
          id: business.id,
          name: business.name,
          createdAt: business.createdAt,
          inactivatedAt: business.inactivatedAt,
          members: business._count.businessUsers,
          clients: business._count.debtors,
        })),
        member: memberships.map((membership) => ({
          id: membership.business.id,
          name: membership.business.name,
          role: membership.role,
          since: membership.createdAt,
          inactivatedAt: membership.business.inactivatedAt,
        })),
        client: clientOf.map((debtor) => ({
          businessId: debtor.business.id,
          businessName: debtor.business.name,
          businessInactivatedAt: debtor.business.inactivatedAt,
          removedAt: debtor.inactivatedAt,
        })),
      },
      sessions: sessions.map((session) => ({
        familyId: session.familyId,
        channel:
          session.audience === RefreshTokenAudience.BACKOFFICE
            ? 'BACKOFFICE'
            : 'APP',
        deviceId: session.deviceId,
        deviceName: session.deviceName,
        lastUsedAt: session.createdAt,
        expiresAt: session.expiresAt,
      })),
      consents: consents.map((consent) => ({
        type: consent.document.type,
        version: consent.document.version,
        acceptedAt: consent.acceptedAt,
        revokedAt: consent.revokedAt,
      })),
      dataRequests,
    };
  }

  /** Eventos de `AuthLog`, del más reciente al más viejo. */
  async authEvents(
    id: string,
    query: AuthEventsQueryDto,
    actor: Actor,
    context?: RequestContext,
  ) {
    await this.requirePerson(id);
    const page = await paginate(
      this.prisma.authLog,
      {
        where: { userId: id, ...(query.event ? { event: query.event } : {}) },
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        select: {
          id: true,
          event: true,
          reason: true,
          identifier: true,
          ipAddress: true,
          userAgent: true,
          deviceId: true,
          deviceName: true,
          createdAt: true,
        },
      },
      query,
    );

    // Solo la primera página: paginar no llena la tabla de registros.
    if (query.page === 1) {
      await this.audit.record({
        action: AdminAction.USER_AUTH_EVENTS_VIEWED,
        adminId: actor.id,
        targetUserId: id,
        meta: query.event ? { event: query.event } : undefined,
        context,
      });
    }
    return page;
  }

  /** Lo que los ADMIN hicieron o consultaron sobre esta persona. */
  async adminLog(id: string, query: AdminPageQueryDto) {
    await this.requirePerson(id);
    return paginate(
      this.prisma.adminAuditLog,
      {
        where: { targetUserId: id },
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        select: {
          id: true,
          action: true,
          adminId: true,
          dataRequestId: true,
          reason: true,
          meta: true,
          createdAt: true,
        },
      },
      query,
    );
  }

  stateCode(
    person: Pick<
      User,
      'inactivatedAt' | 'inactivatedBy' | 'deletionScheduledAt' | 'anonymizedAt'
    >,
  ): PersonStateCode {
    if (person.anonymizedAt) return 'ANONYMIZED';
    return this.accountLifecycle.loginState(person as User);
  }

  private async requirePerson(id: string): Promise<Person> {
    const person = await this.prisma.user.findUnique({
      where: { id },
      select: personSelect,
    });
    if (!person) throw new NotFoundException('No existe esa persona');
    return person;
  }

  private matchedBy(person: Person, value: string): SearchMatch[] {
    const matches: SearchMatch[] = [];
    if (person.id === value.toLowerCase()) matches.push('ID');
    if (person.email && person.email === normalizeEmail(value)) {
      matches.push('EMAIL');
    }
    if (person.phone && person.phone === normalizePhone(value)) {
      matches.push('PHONE');
    }
    const documentCandidates = [
      value,
      value.replace(/\D/g, ''),
      value.replace(/[\s.-]/g, '').toUpperCase(),
    ];
    if (documentCandidates.includes(person.documentNumber)) {
      matches.push('DOCUMENT');
    }
    return matches;
  }
}
