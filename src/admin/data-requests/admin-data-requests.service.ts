import {
  BadRequestException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import {
  AdminAction,
  DataRequest,
  DataRequestStatus,
  Prisma,
} from '@prisma/client';
import type { RequestContext } from 'src/auth-log/auth-log.types';
import { paginate } from 'src/common/pagination/utils/paginate.util';
import { PrismaService } from 'src/prisma/prisma.service';
import { AdminAuditService } from '../audit/admin-audit.service';
import { ACTIONABLE_STATUSES, dueDateFor } from './data-request.rules';
import {
  CreateDataRequestDto,
  DataRequestListQueryDto,
  DataRequestResolutionDto,
} from './dto/data-requests.dto';

type Actor = { id: string };

/** Lo que se muestra de una solicitud. Nunca el código de la página web. */
const dataRequestSelect = {
  id: true,
  number: true,
  type: true,
  status: true,
  channel: true,
  userId: true,
  contactEmail: true,
  contactPhone: true,
  requesterName: true,
  description: true,
  identityVerification: true,
  verifiedAt: true,
  createdById: true,
  assignedToId: true,
  resolution: true,
  dueAt: true,
  resolvedAt: true,
  createdAt: true,
  updatedAt: true,
} satisfies Prisma.DataRequestSelect;

type DataRequestView = Prisma.DataRequestGetPayload<{
  select: typeof dataRequestSelect;
}>;

/**
 * Solicitudes de datos de la Ley 1581 en el backoffice: registrar las que
 * llegan por correo, teléfono u otro canal, tomarlas, resolverlas o
 * rechazarlas. Cada paso queda en `AdminAuditLog` en la misma transacción.
 */
@Injectable()
export class AdminDataRequestsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AdminAuditService,
  ) {}

  async list(query: DataRequestListQueryDto, actor: Actor) {
    const where: Prisma.DataRequestWhereInput = {
      status: query.status ?? { not: DataRequestStatus.PENDING_VERIFICATION },
      ...(query.type ? { type: query.type } : {}),
      ...(query.assignedToMe ? { assignedToId: actor.id } : {}),
    };
    const page = await paginate(
      this.prisma.dataRequest,
      {
        where,
        // Primero las que vencen antes; las cerradas no tienen urgencia.
        orderBy: [
          { dueAt: { sort: 'asc', nulls: 'last' } },
          { createdAt: 'asc' },
        ],
        select: dataRequestSelect,
      },
      query,
    );
    return {
      ...page,
      data: await this.withPeople(page.data),
    };
  }

  async detail(id: string, actor: Actor, context?: RequestContext) {
    const request = await this.require(id);
    const history = await this.prisma.adminAuditLog.findMany({
      where: { dataRequestId: id },
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
      select: {
        id: true,
        action: true,
        adminId: true,
        reason: true,
        createdAt: true,
      },
    });

    await this.audit.record({
      action: AdminAction.DATA_REQUEST_VIEWED,
      adminId: actor.id,
      targetUserId: request.userId,
      dataRequestId: id,
      context,
    });

    const [withPerson] = await this.withPeople([request]);
    return { ...withPerson, history };
  }

  /** Una solicitud que llegó por otro canal, con la identidad ya verificada. */
  async create(
    dto: CreateDataRequestDto,
    actor: Actor,
    context?: RequestContext,
  ) {
    if (!dto.userId && !dto.contactEmail && !dto.contactPhone) {
      throw new BadRequestException(
        'Indica la cuenta o al menos un correo o celular de contacto',
      );
    }
    if (dto.userId) {
      const user = await this.prisma.user.findUnique({
        where: { id: dto.userId },
        select: { id: true },
      });
      if (!user) throw new BadRequestException('No existe esa cuenta');
    }

    const now = new Date();
    return this.prisma.$transaction(async (tx) => {
      const created = await tx.dataRequest.create({
        data: {
          type: dto.type,
          status: DataRequestStatus.OPEN,
          channel: dto.channel,
          userId: dto.userId ?? null,
          contactEmail: dto.contactEmail ?? null,
          contactPhone: dto.contactPhone ?? null,
          requesterName: dto.requesterName ?? null,
          description: dto.description,
          identityVerification: dto.identityVerification,
          verifiedAt: now,
          createdById: actor.id,
          dueAt: dueDateFor(dto.type, now),
        },
        select: dataRequestSelect,
      });
      await this.audit.record(
        {
          action: AdminAction.DATA_REQUEST_CREATED,
          adminId: actor.id,
          targetUserId: created.userId,
          dataRequestId: created.id,
          context,
        },
        tx,
      );
      return created;
    });
  }

  /** La toma: queda en curso y asignada a quien la toma (aunque tuviera otro). */
  async assign(id: string, actor: Actor, context?: RequestContext) {
    const request = await this.require(id);
    return this.transition(
      request,
      {
        status: DataRequestStatus.IN_PROGRESS,
        assignedToId: actor.id,
      },
      {
        action: AdminAction.DATA_REQUEST_ASSIGNED,
        actor,
        meta: request.assignedToId
          ? { previousAssigneeId: request.assignedToId }
          : undefined,
        context,
      },
    );
  }

  async resolve(
    id: string,
    dto: DataRequestResolutionDto,
    actor: Actor,
    context?: RequestContext,
  ) {
    return this.close(id, DataRequestStatus.RESOLVED, dto, actor, context);
  }

  async reject(
    id: string,
    dto: DataRequestResolutionDto,
    actor: Actor,
    context?: RequestContext,
  ) {
    return this.close(id, DataRequestStatus.REJECTED, dto, actor, context);
  }

  private async close(
    id: string,
    status: DataRequestStatus,
    dto: DataRequestResolutionDto,
    actor: Actor,
    context?: RequestContext,
  ) {
    const request = await this.require(id);
    return this.transition(
      request,
      {
        status,
        resolution: dto.resolution,
        resolvedAt: new Date(),
        assignedToId: request.assignedToId ?? actor.id,
      },
      {
        action:
          status === DataRequestStatus.RESOLVED
            ? AdminAction.DATA_REQUEST_RESOLVED
            : AdminAction.DATA_REQUEST_REJECTED,
        actor,
        reason: dto.resolution,
        context,
      },
    );
  }

  /**
   * Cambia el estado solo si sigue abierta o en curso: si otro ADMIN la
   * cerró mientras tanto, responde 400 y no cambia nada.
   */
  private async transition(
    request: DataRequestView,
    data: Prisma.DataRequestUpdateInput,
    audit: {
      action: AdminAction;
      actor: Actor;
      reason?: string;
      meta?: Prisma.InputJsonValue;
      context?: RequestContext;
    },
  ) {
    return this.prisma.$transaction(async (tx) => {
      const { count } = await tx.dataRequest.updateMany({
        where: { id: request.id, status: { in: ACTIONABLE_STATUSES } },
        data: data,
      });
      if (count === 0) {
        throw new BadRequestException(
          request.status === DataRequestStatus.PENDING_VERIFICATION
            ? 'La solicitud todavía no se confirmó con el código del correo'
            : 'La solicitud ya está cerrada',
        );
      }
      await this.audit.record(
        {
          action: audit.action,
          adminId: audit.actor.id,
          targetUserId: request.userId,
          dataRequestId: request.id,
          reason: audit.reason,
          meta: audit.meta,
          context: audit.context,
        },
        tx,
      );
      return tx.dataRequest.findUniqueOrThrow({
        where: { id: request.id },
        select: dataRequestSelect,
      });
    });
  }

  private async require(id: string): Promise<DataRequestView> {
    const request = await this.prisma.dataRequest.findUnique({
      where: { id },
      select: dataRequestSelect,
    });
    if (!request) throw new NotFoundException('No existe esa solicitud');
    return request;
  }

  /** Agrega el nombre de la persona: `userId` no es relación (sobrevive a la anonimización). */
  private async withPeople<T extends Pick<DataRequest, 'userId'>>(
    requests: T[],
  ) {
    const ids = [
      ...new Set(requests.map((r) => r.userId).filter((id) => id !== null)),
    ];
    const people = ids.length
      ? await this.prisma.user.findMany({
          where: { id: { in: ids } },
          select: { id: true, firstName: true, lastName: true },
        })
      : [];
    const byId = new Map(people.map((p) => [p.id, p]));
    return requests.map((request) => ({
      ...request,
      person: request.userId ? (byId.get(request.userId) ?? null) : null,
    }));
  }
}
