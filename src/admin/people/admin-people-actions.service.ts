import {
  BadRequestException,
  ForbiddenException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import {
  AdminAction,
  DataRequestStatus,
  DataRequestType,
} from '@prisma/client';
import { AccountLifecycleService } from 'src/account-lifecycle/account-lifecycle.service';
import type { RequestContext } from 'src/auth-log/auth-log.types';
import { AuthService } from 'src/auth/auth.service';
import { PrismaService } from 'src/prisma/prisma.service';
import { EmailProvider } from 'src/providers/email.provider';
import { UsersService } from 'src/users/users.service';
import { BACKOFFICE_ROLES } from '../admin-permissions';
import { AdminAuditService } from '../audit/admin-audit.service';
import {
  AdminContactUpdateDto,
  AdminReasonDto,
  AdminReasonOnlyDto,
  AdminScheduleDeletionDto,
} from './dto/admin-actions.dto';

type Actor = { id: string };

const OPEN_STATUSES: DataRequestStatus[] = [
  DataRequestStatus.OPEN,
  DataRequestStatus.IN_PROGRESS,
];

/**
 * Lo que un ADMIN puede cambiar de una persona desde el backoffice. Cada
 * acción exige motivo, usa el service del módulo dueño de la regla y deja
 * `AdminAuditLog` en la misma transacción que el cambio. Ninguna acción se
 * puede hacer sobre una cuenta ADMIN ni sobre la propia.
 * Ver docs/backoffice/etapa-1.md#reglas.
 */
@Injectable()
export class AdminPeopleActionsService {
  private readonly logger = new Logger(AdminPeopleActionsService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AdminAuditService,
    private readonly users: UsersService,
    private readonly authService: AuthService,
    private readonly accountLifecycle: AccountLifecycleService,
    private readonly email: EmailProvider,
  ) {}

  async updateContact(
    targetId: string,
    dto: AdminContactUpdateDto,
    actor: Actor,
    context?: RequestContext,
  ) {
    const target = await this.requireManageable(targetId, actor);
    if (target.anonymizedAt) {
      throw new BadRequestException(
        'La cuenta fue eliminada: no tiene datos que corregir',
      );
    }
    await this.assertDataRequest(dto.dataRequestId, targetId);

    const { reason, dataRequestId, ...fields } = dto;
    const result = await this.users.updateContact(
      targetId,
      fields,
      (tx, changed) =>
        this.audit.record(
          {
            action: AdminAction.USER_CONTACT_UPDATED,
            adminId: actor.id,
            targetUserId: targetId,
            dataRequestId,
            reason,
            meta: { changed },
            context,
          },
          tx,
        ),
    );

    const email = result.changed.email;
    if (email) {
      // Al anterior y al nuevo: si la persona no lo pidió, se entera.
      const recipients = [email.from, email.to].filter(
        (value): value is string => !!value,
      );
      await Promise.all(
        recipients.map((to) =>
          this.email
            .sendEmailChangedBySupportNotice(to, email.to)
            .catch((error: unknown) =>
              this.logger.error(
                'No se pudo enviar el aviso de cambio de correo',
                error instanceof Error ? error.stack : String(error),
              ),
            ),
        ),
      );
    }
    return result;
  }

  async revokeSessions(
    targetId: string,
    dto: AdminReasonOnlyDto,
    actor: Actor,
    context?: RequestContext,
  ) {
    await this.requireManageable(targetId, actor);
    const { closed } = await this.authService.revokeAppSessions(
      targetId,
      context,
      (tx) =>
        this.audit.record(
          {
            action: AdminAction.USER_SESSIONS_REVOKED,
            adminId: actor.id,
            targetUserId: targetId,
            reason: dto.reason,
            context,
          },
          tx,
        ),
    );
    return { message: 'Sesiones cerradas', closed };
  }

  async deactivate(
    targetId: string,
    dto: AdminReasonDto,
    actor: Actor,
    context?: RequestContext,
  ) {
    await this.requireManageable(targetId, actor);
    await this.assertDataRequest(dto.dataRequestId, targetId);
    return this.accountLifecycle.deactivateByAdmin(
      targetId,
      actor.id,
      context,
      (tx) =>
        this.audit.record(
          {
            action: AdminAction.USER_DEACTIVATED,
            adminId: actor.id,
            targetUserId: targetId,
            dataRequestId: dto.dataRequestId,
            reason: dto.reason,
            context,
          },
          tx,
        ),
    );
  }

  async reactivate(
    targetId: string,
    dto: AdminReasonDto,
    actor: Actor,
    context?: RequestContext,
  ) {
    await this.requireManageable(targetId, actor);
    await this.assertDataRequest(dto.dataRequestId, targetId);
    return this.accountLifecycle.reactivateByAdmin(targetId, context, (tx) =>
      this.audit.record(
        {
          action: AdminAction.USER_REACTIVATED,
          adminId: actor.id,
          targetUserId: targetId,
          dataRequestId: dto.dataRequestId,
          reason: dto.reason,
          context,
        },
        tx,
      ),
    );
  }

  async deletionPreview(targetId: string, actor: Actor) {
    await this.requireManageable(targetId, actor);
    return this.accountLifecycle.getDeletionPreview(targetId);
  }

  /**
   * Programa la eliminación de quien la pidió por otro canal. Exige una
   * solicitud `DELETION` de esa persona, verificada y abierta, que queda
   * resuelta en la misma transacción.
   */
  async scheduleDeletion(
    targetId: string,
    dto: AdminScheduleDeletionDto,
    actor: Actor,
    context?: RequestContext,
  ) {
    await this.requireManageable(targetId, actor);
    const request = await this.prisma.dataRequest.findUnique({
      where: { id: dto.dataRequestId },
    });
    if (
      !request ||
      request.userId !== targetId ||
      request.type !== DataRequestType.DELETION ||
      !OPEN_STATUSES.includes(request.status) ||
      !request.verifiedAt
    ) {
      throw new BadRequestException({
        statusCode: 400,
        error: 'DELETION_REQUEST_REQUIRED',
        message:
          'Hace falta una solicitud de eliminación de esta persona, abierta y con la identidad verificada',
      });
    }

    return this.accountLifecycle.scheduleDeletion(targetId, {
      acknowledgeBusinessClosure: dto.acknowledgeBusinessClosure,
      source: 'ADMIN',
      context,
      inTransaction: async (tx) => {
        // Solo si nadie la cerró mientras tanto.
        const { count } = await tx.dataRequest.updateMany({
          where: { id: request.id, status: { in: OPEN_STATUSES } },
          data: {
            status: DataRequestStatus.RESOLVED,
            resolvedAt: new Date(),
            assignedToId: request.assignedToId ?? actor.id,
            resolution: `Eliminación programada desde el backoffice. ${dto.reason}`,
          },
        });
        if (count === 0) {
          throw new BadRequestException('La solicitud ya se cerró');
        }
        await this.audit.record(
          {
            action: AdminAction.USER_DELETION_SCHEDULED,
            adminId: actor.id,
            targetUserId: targetId,
            dataRequestId: request.id,
            reason: dto.reason,
            context,
          },
          tx,
        );
      },
    });
  }

  /** La persona existe, no es la propia cuenta y no es una cuenta ADMIN. */
  private async requireManageable(targetId: string, actor: Actor) {
    const target = await this.prisma.user.findUnique({
      where: { id: targetId },
      select: { id: true, role: true, anonymizedAt: true },
    });
    if (!target) throw new NotFoundException('No existe esa persona');
    if (target.id === actor.id || BACKOFFICE_ROLES.includes(target.role)) {
      throw new ForbiddenException(
        'Desde el backoffice no se actúa sobre cuentas del equipo ni sobre la propia',
      );
    }
    return target;
  }

  /** Si se cita una solicitud de datos, tiene que ser de esta persona. */
  private async assertDataRequest(
    dataRequestId: string | undefined,
    targetId: string,
  ) {
    if (!dataRequestId) return;
    const request = await this.prisma.dataRequest.findUnique({
      where: { id: dataRequestId },
      select: { userId: true },
    });
    if (!request || request.userId !== targetId) {
      throw new BadRequestException(
        'La solicitud de datos no existe o no es de esta persona',
      );
    }
  }
}
