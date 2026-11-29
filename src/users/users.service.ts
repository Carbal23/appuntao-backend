import {
  BadRequestException,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { AuthLogEvent, LegalAudience, Prisma, Role } from '@prisma/client';
import { CreateUserDto } from './dto/create-user.dto';
import * as bcrypt from 'bcrypt';
import { UpdateUserDto } from './dto/update-user.dto';
import { UserSafe, userSafeSelect } from './user.select';
import { UserDashboardDto } from './dto/user-dashboard.dto';
import { ChangePasswordDto } from './dto/change-password.dto';
import { AuthLogService } from 'src/auth-log/auth-log.service';
import { LegalService } from 'src/legal/legal.service';
import {
  AuthLogReason,
  type RequestContext,
} from 'src/auth-log/auth-log.types';
import { EmailVerificationService } from 'src/email-verification/email-verification.service';
import {
  documentNumberError,
  normalizeDocumentNumber,
} from 'src/common/validation/contact.validators';

/** Los datos de contacto que corrige el backoffice. */
const CONTACT_FIELDS = [
  'email',
  'phone',
  'documentType',
  'documentNumber',
] as const;

export type ContactUpdate = Pick<
  UpdateUserDto,
  (typeof CONTACT_FIELDS)[number]
>;

/** Lo que cambió: valor anterior y nuevo de cada campo. */
export type ContactDiff = Partial<
  Record<(typeof CONTACT_FIELDS)[number], { from: string | null; to: string }>
>;

const ADMIN_ONLY_FIELDS = [
  'email',
  'phone',
  'documentType',
  'documentNumber',
  'role',
] as const;

@Injectable()
export class UsersService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly authLog: AuthLogService,
    private readonly legalService: LegalService,
    private readonly emailVerification: EmailVerificationService,
  ) {}

  /**
   * Registro. Si este entorno exige el correo verificado, le envía el código
   * de una vez y responde `emailVerificationRequired: true`: la app pasa a
   * pedírselo antes del login.
   */
  async create(
    data: CreateUserDto,
    context?: RequestContext,
  ): Promise<UserSafe & { emailVerificationRequired: boolean }> {
    const { acceptedLegalDocumentIds, ...userData } = data;
    await this.legalService.assertAcceptsCurrent(
      acceptedLegalDocumentIds,
      LegalAudience.ALL_USERS,
    );

    const existingUser = await this.prisma.user.findFirst({
      where: {
        OR: [
          ...(data.email ? [{ email: data.email }] : []),
          ...(data.phone ? [{ phone: data.phone }] : []),
          { documentNumber: data.documentNumber },
        ],
      },
    });

    if (existingUser) {
      if (existingUser.inactivatedAt) {
        throw new BadRequestException(
          `Ya existe una cuenta con ${
            existingUser.email === data.email
              ? 'este correo electrónico'
              : existingUser.phone === data.phone
                ? 'este número de teléfono'
                : 'este número de documento'
          }, pero está desactivada. Inicia sesión para reactivarla o comunícate con soporte.`,
        );
      }

      if (existingUser.email === data.email) {
        throw new BadRequestException(
          'El correo electrónico ya está registrado.',
        );
      }
      if (existingUser.phone === data.phone) {
        throw new BadRequestException(
          'El número de teléfono ya está registrado.',
        );
      }
      if (existingUser.documentNumber === data.documentNumber) {
        throw new BadRequestException(
          'El número de documento ya está registrado.',
        );
      }
    }
    const hashedPassword: string = await bcrypt.hash(data.password, 10);

    try {
      const user = await this.prisma.$transaction(async (tx) => {
        const created = await tx.user.create({
          data: {
            ...userData,
            role: Role.USER,
            password: hashedPassword,
          },
          select: userSafeSelect,
        });
        await this.legalService.recordConsents(
          tx,
          created.id,
          acceptedLegalDocumentIds,
          context,
        );

        return created;
      });

      const emailVerificationRequired = this.emailVerification.isPending(user);
      if (emailVerificationRequired) {
        this.emailVerification.sendCode(user.email!, context);
      }

      return { ...user, emailVerificationRequired };
    } catch (error) {
      if (error instanceof Prisma.PrismaClientKnownRequestError) {
        if (error.code === 'P2002') {
          const field = (error.meta?.target as string[])?.join(', ');
          throw new BadRequestException(
            `Ya existe un usuario con el campo único: ${field}.`,
          );
        }
      }
      throw error;
    }
  }

  async findAll(): Promise<UserSafe[]> {
    const users = this.prisma.user.findMany({
      where: { inactivatedAt: null },
      select: userSafeSelect,
    });

    return users;
  }

  async findOne(id: string, actor: UserSafe): Promise<UserSafe | null> {
    if (actor.id !== id && actor.role !== Role.ADMIN) {
      throw new ForbiddenException('No puedes ver los datos de otro usuario');
    }

    const user = await this.prisma.user.findUnique({
      where: { id },
      select: userSafeSelect,
    });
    if (!user) throw new NotFoundException('User not found');

    return user;
  }

  async update(
    id: string,
    data: UpdateUserDto,
    actor: UserSafe,
  ): Promise<UserSafe> {
    this.assertCanManage(actor, id);

    const restricted = ADMIN_ONLY_FIELDS.filter(
      (field) => data[field] !== undefined,
    );
    if (restricted.length && actor.role !== Role.ADMIN) {
      throw new ForbiddenException(
        `Solo un administrador puede modificar: ${restricted.join(', ')}`,
      );
    }

    // PartialType deja pasar `null` sin validarlo. Ningún campo editable se
    // puede vaciar: correo y teléfono son obligatorios desde el registro.
    const cleared = Object.entries(data)
      .filter(([, value]) => value === null)
      .map(([field]) => field);
    if (cleared.length) {
      throw new BadRequestException(
        `Estos campos no se pueden dejar vacíos: ${cleared.join(', ')}`,
      );
    }

    const user = await this.prisma.user.findUnique({
      where: { id },
      select: userSafeSelect,
    });
    if (!user) throw new NotFoundException('User not found');

    const changes = this.buildChanges(user, data);

    try {
      return await this.prisma.user.update({
        where: { id },
        data: changes,
        select: userSafeSelect,
      });
    } catch (error) {
      throw this.uniqueViolation(error);
    }
  }

  /**
   * Corregir correo, celular o documento desde el backoffice. Mismas reglas
   * que `update` para un ADMIN. `inTransaction` corre en la misma transacción
   * que el cambio (el registro en `AdminAuditLog`): si falla uno, no queda el
   * otro. Responde 400 si nada cambia.
   */
  async updateContact(
    id: string,
    data: ContactUpdate,
    inTransaction: (
      tx: Prisma.TransactionClient,
      changed: ContactDiff,
    ) => Promise<void>,
  ): Promise<{ user: UserSafe; changed: ContactDiff }> {
    const cleared = Object.entries(data)
      .filter(([, value]) => value === null)
      .map(([field]) => field);
    if (cleared.length) {
      throw new BadRequestException(
        `Estos campos no se pueden dejar vacíos: ${cleared.join(', ')}`,
      );
    }

    const before = await this.prisma.user.findUnique({
      where: { id },
      select: userSafeSelect,
    });
    if (!before) throw new NotFoundException('User not found');

    const changes = this.buildChanges(before, data);
    const changed: ContactDiff = {};
    for (const field of CONTACT_FIELDS) {
      const next = changes[field] as string | undefined;
      if (next !== undefined && next !== before[field]) {
        changed[field] = { from: before[field], to: next };
      }
    }
    if (!Object.keys(changed).length) {
      throw new BadRequestException('No hay cambios: los datos ya son esos');
    }
    // Solo lo que cambia; así un correo igual no queda sin verificar.
    const toSave: Prisma.UserUpdateInput = Object.fromEntries(
      Object.entries(changed).map(([field, diff]) => [field, diff.to]),
    );
    if (changed.email) toSave.emailVerifiedAt = null;

    try {
      const user = await this.prisma.$transaction(async (tx) => {
        const updated = await tx.user.update({
          where: { id },
          data: toSave,
          select: userSafeSelect,
        });
        await inTransaction(tx, changed);
        return updated;
      });
      return { user, changed };
    } catch (error) {
      throw this.uniqueViolation(error);
    }
  }

  private uniqueViolation(error: unknown): unknown {
    if (
      error instanceof Prisma.PrismaClientKnownRequestError &&
      error.code === 'P2002'
    ) {
      const field = (error.meta?.target as string[])?.join(', ');
      return new BadRequestException(
        `Ya existe un usuario con el campo único: ${field}.`,
      );
    }
    return error;
  }

  /**
   * Los cambios a guardar, validados. El documento se valida como queda
   * guardado: tipo y número pueden llegar por separado.
   */
  private buildChanges(
    user: UserSafe,
    data: UpdateUserDto,
  ): Prisma.UserUpdateInput {
    const changes: Prisma.UserUpdateInput = { ...data };

    // Un correo nuevo hay que volver a verificarlo.
    if (data.email !== undefined && data.email !== user.email) {
      changes.emailVerifiedAt = null;
    }

    /**
     * La regla del número depende del tipo, y pueden llegar por separado: si
     * solo viene el número, el DTO no conoce el tipo y no lo validaba. Se
     * valida la pareja como queda guardada, igual que en debtors.
     */
    if (data.documentType !== undefined || data.documentNumber !== undefined) {
      const finalType = data.documentType ?? user.documentType;
      const finalNumber = normalizeDocumentNumber(
        data.documentNumber ?? user.documentNumber,
        finalType,
      ) as string;
      const error = documentNumberError(finalType, finalNumber);
      if (error) {
        throw new BadRequestException({
          statusCode: 400,
          message: error,
          errors: { documentNumber: error },
        });
      }
      if (finalNumber !== user.documentNumber) {
        changes.documentNumber = finalNumber;
      }
    }

    return changes;
  }

  async changePassword(
    userId: string,
    dto: ChangePasswordDto,
    context?: RequestContext,
  ): Promise<{ message: string }> {
    const user = await this.prisma.user.findUnique({
      where: { id: userId },
      select: { password: true },
    });
    if (!user?.password) throw new NotFoundException('User not found');

    const matches = await bcrypt.compare(dto.currentPassword, user.password);
    if (!matches) {
      await this.authLog.record({
        event: AuthLogEvent.PASSWORD_CHANGE_FAILED,
        userId,
        reason: AuthLogReason.WRONG_CURRENT_PASSWORD,
        context,
      });
      throw new BadRequestException('La contraseña actual no es correcta');
    }

    const hashedPassword = await bcrypt.hash(dto.newPassword, 10);

    await this.prisma.$transaction([
      this.prisma.user.update({
        where: { id: userId },
        data: { password: hashedPassword },
      }),
      this.prisma.refreshToken.deleteMany({ where: { userId } }),
    ]);

    await this.authLog.record({
      event: AuthLogEvent.PASSWORD_CHANGED,
      userId,
      context,
    });

    return { message: 'Contraseña actualizada correctamente' };
  }

  private assertCanManage(actor: UserSafe, targetId: string) {
    if (actor.id !== targetId && actor.role !== Role.ADMIN) {
      throw new ForbiddenException('No puedes modificar a otro usuario');
    }
  }

  async getUserDashboard(userId: string): Promise<UserDashboardDto> {
    const userExists = await this.prisma.user.findUnique({
      where: { id: userId },
      select: { id: true },
    });

    if (!userExists) throw new NotFoundException('Usuario no encontrado');

    const [ownedBusinesses, workingBusinesses, clientBusinesses] =
      await Promise.all([
        // Los propios incluyen los inactivos (marcados con inactivatedAt):
        // el dueño todavía puede descargar su información.
        this.prisma.business.findMany({
          where: { ownerId: userId },
          select: {
            id: true,
            name: true,
            address: true,
            currency: true,
            createdAt: true,
            inactivatedAt: true,
          },
        }),
        // Donde trabaja: solo negocios activos que no son suyos (el dueño
        // también figura como miembro OWNER y salía repetido).
        this.prisma.businessUser.findMany({
          where: {
            userId,
            business: { ownerId: { not: userId }, inactivatedAt: null },
          },
          select: {
            id: true,
            role: true,
            business: {
              select: {
                id: true,
                name: true,
                address: true,
                currency: true,
              },
            },
          },
        }),
        this.prisma.debtor.findMany({
          where: {
            userId,
            inactivatedAt: null,
            business: { inactivatedAt: null },
          },
          select: {
            id: true,
            name: true,
            phone: true,
            business: {
              select: {
                id: true,
                name: true,
                currency: true,
              },
            },
          },
        }),
      ]);

    return {
      ownedBusinesses,
      workingBusinesses,
      clientBusinesses,
    };
  }
}
