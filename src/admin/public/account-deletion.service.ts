import { BadRequestException, Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import {
  DataRequest,
  DataRequestChannel,
  DataRequestStatus,
  DataRequestType,
  Prisma,
  User,
} from '@prisma/client';
import { AccountLifecycleService } from 'src/account-lifecycle/account-lifecycle.service';
import type { RequestContext } from 'src/auth-log/auth-log.types';
import {
  CodeHasher,
  createCodeHasher,
  generateCode,
} from 'src/auth/one-time-code';
import { PrismaService } from 'src/prisma/prisma.service';
import { EmailProvider } from 'src/providers/email.provider';
import { BACKOFFICE_ROLES } from '../admin-permissions';
import {
  dueDateFor,
  formatLongDate,
  RESPONSE_BUSINESS_DAYS,
} from '../data-requests/data-request.rules';
import {
  AccountDeletionConfirmDto,
  AccountDeletionRequestDto,
} from './dto/account-deletion.dto';

/** Mismas reglas que el código para recuperar la contraseña. */
export const DELETION_CODE_TTL_MINUTES = 15;
export const DELETION_CODE_MAX_ATTEMPTS = 5;
export const DELETION_CODE_RESEND_SECONDS = 60;
export const DELETION_CODE_DAILY_LIMIT = 5;

const REQUEST_MESSAGE =
  'Si el correo es de una cuenta de Appuntao, te enviamos un código para confirmar la eliminación.';
const INVALID_CODE_MESSAGE =
  'El código no es válido o ya venció. Revísalo o pide uno nuevo.';
const VERIFIED_BY = 'Código enviado al correo de la cuenta (página pública)';

export type AccountDeletionResult =
  | { result: 'SCHEDULED'; deletionScheduledAt: Date; message: string }
  | { result: 'RECEIVED'; number: number; message: string };

/**
 * La página pública para pedir la eliminación de la cuenta (la exige Google
 * Play). Con el código que llega al correo se programa la eliminación sola,
 * igual que desde la app: 15 días de gracia en los que la persona la cancela
 * iniciando sesión. Las cuentas desactivadas por soporte o del equipo quedan
 * para que las atienda una persona.
 *
 * Como en la recuperación de contraseña, nada de lo que responde revela si un
 * correo tiene cuenta. Ver docs/backoffice/etapa-1.md#página-pública-de-eliminación.
 */
@Injectable()
export class AccountDeletionService {
  private readonly logger = new Logger(AccountDeletionService.name);
  private readonly codes: CodeHasher;

  constructor(
    private readonly prisma: PrismaService,
    private readonly accountLifecycle: AccountLifecycleService,
    private readonly email: EmailProvider,
    config: ConfigService,
  ) {
    this.codes = createCodeHasher(
      config.getOrThrow<string>('jwt.secret'),
      'account-deletion-code',
    );
  }

  /**
   * Responde de inmediato y hace el trabajo después: el tiempo de respuesta
   * no delata si el correo tiene cuenta.
   */
  request(
    dto: AccountDeletionRequestDto,
    context?: RequestContext,
  ): { message: string } {
    this.issueCode(dto.email, context).catch((error: unknown) =>
      this.logger.error(
        'No se pudo generar el código para eliminar la cuenta',
        error instanceof Error ? error.stack : String(error),
      ),
    );
    return { message: REQUEST_MESSAGE };
  }

  private async issueCode(
    email: string,
    context?: RequestContext,
  ): Promise<void> {
    const user = await this.prisma.user.findFirst({
      where: { email, anonymizedAt: null },
    });
    if (!user) return;

    if (user.deletionScheduledAt) {
      // Ya está programada: se le recuerda la fecha, sin código.
      await this.send(
        () =>
          this.email.sendAccountDeletionScheduledNotice(
            email,
            formatLongDate(user.deletionScheduledAt!),
          ),
        'el recordatorio de la eliminación programada',
      );
      return;
    }

    const now = new Date();
    const recent = await this.prisma.dataRequest.findMany({
      where: {
        userId: user.id,
        channel: DataRequestChannel.WEB_FORM,
        createdAt: { gt: new Date(now.getTime() - 24 * 60 * 60 * 1000) },
      },
      select: { createdAt: true },
      orderBy: { createdAt: 'desc' },
    });
    const lastSentAgo = recent[0]
      ? now.getTime() - recent[0].createdAt.getTime()
      : Infinity;
    if (lastSentAgo < DELETION_CODE_RESEND_SECONDS * 1000) return;
    if (recent.length >= DELETION_CODE_DAILY_LIMIT) return;

    const code = generateCode();
    // El código nuevo anula los anteriores: solo sirve el último que llegó.
    await this.prisma.$transaction([
      this.prisma.dataRequest.updateMany({
        where: {
          userId: user.id,
          status: DataRequestStatus.PENDING_VERIFICATION,
          codeExpiresAt: { gt: now },
        },
        data: { codeExpiresAt: now },
      }),
      this.prisma.dataRequest.create({
        data: {
          type: DataRequestType.DELETION,
          status: DataRequestStatus.PENDING_VERIFICATION,
          channel: DataRequestChannel.WEB_FORM,
          userId: user.id,
          contactEmail: email,
          description: `Eliminación pedida desde la página pública (IP ${context?.ipAddress ?? 'desconocida'})`,
          codeHash: this.codes.hash(code),
          codeExpiresAt: new Date(
            now.getTime() + DELETION_CODE_TTL_MINUTES * 60_000,
          ),
        },
      }),
    ]);

    await this.send(
      () =>
        this.email.sendAccountDeletionCode(
          email,
          code,
          DELETION_CODE_TTL_MINUTES,
        ),
      'el código para eliminar la cuenta',
    );
  }

  async confirm(
    dto: AccountDeletionConfirmDto,
    context?: RequestContext,
  ): Promise<AccountDeletionResult> {
    const { request, user } = await this.checkCode(dto);

    // Cuentas desactivadas por soporte o del equipo: no se eliminan solas.
    const state = this.accountLifecycle.loginState(user);
    if (state === 'DISABLED' || BACKOFFICE_ROLES.includes(user.role)) {
      const now = new Date();
      const opened = await this.verify(request, {
        status: DataRequestStatus.OPEN,
        dueAt: dueDateFor(DataRequestType.DELETION, now),
        description: `${request.description ?? ''} · Requiere revisión: ${
          state === 'DISABLED'
            ? 'la cuenta está desactivada por soporte'
            : 'cuenta del equipo'
        }`,
      });
      const days = RESPONSE_BUSINESS_DAYS[DataRequestType.DELETION];
      void this.send(
        () =>
          this.email.sendDataRequestReceivedNotice(
            dto.email,
            opened.number,
            days,
          ),
        'el acuse de la solicitud',
      );
      return {
        result: 'RECEIVED',
        number: opened.number,
        message: `Recibimos tu solicitud n.º ${opened.number}. Nuestro equipo la revisará y te responderá a tu correo en máximo ${days} días hábiles.`,
      };
    }

    // Se revisa antes de consumir la solicitud, para que pueda volver a
    // confirmar con la casilla marcada y el mismo código.
    const { ownedBusinesses } = await this.accountLifecycle.getDeletionPreview(
      user.id,
    );
    if (ownedBusinesses.length && !dto.acknowledgeBusinessClosure) {
      throw new BadRequestException({
        statusCode: 400,
        error: 'BUSINESS_CLOSURE_ACK_REQUIRED',
        message:
          'Eres dueña o dueño de negocios activos. Al eliminar tu cuenta se cerrarán y sus datos se eliminarán más adelante. Confirma que lo entiendes.',
        ownedBusinesses: ownedBusinesses.map((b) => ({ name: b.name })),
      });
    }

    const { deletionScheduledAt } =
      await this.accountLifecycle.scheduleDeletion(user.id, {
        acknowledgeBusinessClosure: dto.acknowledgeBusinessClosure,
        source: 'WEB_FORM',
        context,
        inTransaction: async (tx) => {
          await this.verify(
            request,
            {
              status: DataRequestStatus.RESOLVED,
              resolvedAt: new Date(),
              resolution:
                'Eliminación programada desde la página pública con el código del correo',
            },
            tx,
          );
        },
      });

    const date = formatLongDate(deletionScheduledAt);
    void this.send(
      () => this.email.sendAccountDeletionScheduledNotice(dto.email, date),
      'el aviso de eliminación programada',
    );
    return {
      result: 'SCHEDULED',
      deletionScheduledAt,
      message: `Tu cuenta se eliminará el ${date}. Si cambias de opinión, inicia sesión en la app antes de esa fecha.`,
    };
  }

  /**
   * Comprueba el código. Cada intento se descuenta antes de comparar, para
   * que varias peticiones a la vez no se pasen del límite; si acierta, se le
   * devuelve. Todos los fallos responden el mismo 400.
   */
  private async checkCode(
    dto: AccountDeletionConfirmDto,
  ): Promise<{ request: DataRequest; user: User }> {
    const request = await this.prisma.dataRequest.findFirst({
      where: {
        contactEmail: dto.email,
        channel: DataRequestChannel.WEB_FORM,
        status: DataRequestStatus.PENDING_VERIFICATION,
        codeHash: { not: null },
        codeExpiresAt: { gt: new Date() },
      },
      orderBy: { createdAt: 'desc' },
    });
    if (!request?.codeHash) throw new BadRequestException(INVALID_CODE_MESSAGE);

    const { count } = await this.prisma.dataRequest.updateMany({
      where: {
        id: request.id,
        codeAttempts: { lt: DELETION_CODE_MAX_ATTEMPTS },
      },
      data: { codeAttempts: { increment: 1 } },
    });
    if (count === 0 || !this.codes.matches(dto.code, request.codeHash)) {
      throw new BadRequestException(INVALID_CODE_MESSAGE);
    }
    await this.prisma.dataRequest.update({
      where: { id: request.id },
      data: { codeAttempts: { decrement: 1 } },
    });

    const user = request.userId
      ? await this.prisma.user.findFirst({
          where: { id: request.userId, anonymizedAt: null },
        })
      : null;
    if (!user) throw new BadRequestException(INVALID_CODE_MESSAGE);
    return { request, user };
  }

  /**
   * Marca la solicitud como verificada (el código ya no sirve) y le pone su
   * estado. Solo si sigue pendiente: dos confirmaciones a la vez no pasan.
   */
  private async verify(
    request: DataRequest,
    data: Prisma.DataRequestUpdateManyMutationInput,
    db: Prisma.TransactionClient = this.prisma,
  ): Promise<DataRequest> {
    const { count } = await db.dataRequest.updateMany({
      where: {
        id: request.id,
        status: DataRequestStatus.PENDING_VERIFICATION,
      },
      data: {
        ...data,
        verifiedAt: new Date(),
        identityVerification: VERIFIED_BY,
        codeHash: null,
        codeExpiresAt: null,
      },
    });
    if (count === 0) throw new BadRequestException(INVALID_CODE_MESSAGE);
    return db.dataRequest.findUniqueOrThrow({ where: { id: request.id } });
  }

  /** Si un correo no sale, queda en el log y la respuesta no cambia. */
  private async send(
    sendEmail: () => Promise<{ error: { message: string } | null }>,
    what: string,
  ): Promise<void> {
    try {
      const result = await sendEmail();
      if (result.error) {
        this.logger.error(`No se pudo enviar ${what}: ${result.error.message}`);
      }
    } catch (error) {
      this.logger.error(
        `No se pudo enviar ${what}`,
        error instanceof Error ? error.stack : String(error),
      );
    }
  }
}
