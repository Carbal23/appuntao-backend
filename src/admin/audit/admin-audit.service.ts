import { Injectable } from '@nestjs/common';
import { AdminAction, Prisma } from '@prisma/client';
import type { RequestContext } from 'src/auth-log/auth-log.types';
import { PrismaService } from 'src/prisma/prisma.service';

export type AdminAuditParams = {
  action: AdminAction;
  /** Quién lo hizo. `null` solo en lo que hace el script de roles. */
  adminId: string | null;
  targetUserId?: string | null;
  dataRequestId?: string | null;
  reason?: string | null;
  meta?: Prisma.InputJsonValue;
  context?: RequestContext;
};

/**
 * Registro de lo que hace y consulta cada ADMIN en el backoffice
 * (`AdminAuditLog`). Es de solo inserción: este service no tiene otro método
 * y la base rechaza `UPDATE` y `DELETE` con un trigger.
 *
 * A diferencia de `AuthLog`, **no es de mejor esfuerzo**: si no se puede
 * registrar, la operación falla. Las acciones se registran en la misma
 * transacción que el cambio (pasando `db`); las consultas, antes de devolver
 * los datos. Así no se ve ni se cambia nada sin que quede registro.
 */
@Injectable()
export class AdminAuditService {
  constructor(private readonly prisma: PrismaService) {}

  async record(
    params: AdminAuditParams,
    db: Prisma.TransactionClient = this.prisma,
  ): Promise<void> {
    await db.adminAuditLog.create({
      data: {
        action: params.action,
        adminId: params.adminId,
        targetUserId: params.targetUserId ?? null,
        dataRequestId: params.dataRequestId ?? null,
        reason: params.reason ?? null,
        meta: params.meta,
        ipAddress: params.context?.ipAddress ?? null,
        userAgent: params.context?.userAgent ?? null,
      },
    });
  }
}
