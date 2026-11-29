import {
  BadRequestException,
  ForbiddenException,
  Injectable,
  UnauthorizedException,
} from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { PrismaService } from 'src/prisma/prisma.service';
import { ConfigService } from '@nestjs/config';
import * as bcrypt from 'bcrypt';
import { LoginDto } from './dto/login.dto';
import { TokenResponseDto } from './dto/token-response.dto';
import {
  AuthLogEvent,
  Prisma,
  RefreshToken,
  RefreshTokenAudience,
  User,
} from '@prisma/client';
import { createHash, randomBytes, randomUUID } from 'crypto';
import type { IJwtPayload } from './interfaces/jwt-payload.interface';
import { UserSafe, userSafeSelect } from 'src/users/user.select';
import { serializeUser } from 'src/users/helpers/user.serializer';
import { userIdentifierConditions } from 'src/common/validation/user-identifier';
import { AuthLogService } from 'src/auth-log/auth-log.service';
import { LegalService } from 'src/legal/legal.service';
import { AccountLifecycleService } from 'src/account-lifecycle/account-lifecycle.service';
import { AuthLogReason, RequestContext } from 'src/auth-log/auth-log.types';
import type { CredentialsCheck } from './interfaces/credentials-check.interface';
import type { Device } from './interfaces/device.interface';
import { EmailVerificationService } from 'src/email-verification/email-verification.service';

/**
 * Margen para reutilizar un refresh token recién rotado sin tratarlo como
 * robo. Si el frontend lanza dos refresh a la vez con el mismo token, el
 * segundo llega unos milisegundos después del primero: se rechaza, pero sin
 * cerrar la sesión. Pasado este margen, la reutilización cierra la sesión.
 */
const REFRESH_REUSE_GRACE_MS = 30_000;

/** Dónde sirve un token: la app o el backoffice. Va en el `aud` del JWT. */
export type TokenAudience = 'app' | 'backoffice';

const REFRESH_AUDIENCE: Record<TokenAudience, RefreshTokenAudience> = {
  app: RefreshTokenAudience.APP,
  backoffice: RefreshTokenAudience.BACKOFFICE,
};

/**
 * Hash bcrypt de una contraseña cualquiera, con el mismo costo que las reales.
 * Si el identificador no corresponde a ninguna cuenta se compara contra este,
 * para que el login tarde lo mismo exista o no la cuenta: si no, el tiempo de
 * respuesta delataba qué correos, teléfonos o documentos están registrados.
 */
const DUMMY_PASSWORD_HASH = bcrypt.hashSync('appuntao-sin-cuenta', 10);

@Injectable()
export class AuthService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly jwtService: JwtService,
    private readonly config: ConfigService,
    private readonly authLog: AuthLogService,
    private readonly legalService: LegalService,
    private readonly accountLifecycle: AccountLifecycleService,
    private readonly emailVerification: EmailVerificationService,
  ) {}

  private async validateCredentials(
    identifier: string,
    password: string,
  ): Promise<CredentialsCheck> {
    const candidates = await this.prisma.user.findMany({
      where: {
        OR: userIdentifierConditions(identifier),
        anonymizedAt: null,
      },
      take: 2,
    });

    if (!candidates.length) {
      await bcrypt.compare(password, DUMMY_PASSWORD_HASH);
    }

    const matches: User[] = [];
    for (const candidate of candidates) {
      if (
        candidate.password &&
        (await bcrypt.compare(password, candidate.password))
      ) {
        matches.push(candidate);
      }
    }

    return {
      user: matches.length === 1 ? matches[0] : null,
      attemptedUserId: candidates.length === 1 ? candidates[0].id : null,
      ambiguous: matches.length > 1,
    };
  }

  /** Comprueba la contraseña. También la usa el login del backoffice. */
  checkCredentials(identifier: string, password: string) {
    return this.validateCredentials(identifier, password);
  }

  accessTokenExpiresInFor(audience: TokenAudience): string {
    return audience === 'backoffice'
      ? this.config.getOrThrow<string>('admin.jwtExpiresIn')
      : this.config.getOrThrow<string>('jwt.expiresIn');
  }

  private get accessTokenExpiresIn(): string {
    return this.accessTokenExpiresInFor('app');
  }

  /**
   * El `aud` separa los tokens de la app de los del backoffice: cada
   * estrategia rechaza los del otro (ver docs/backoffice/etapa-1.md).
   */
  signAccessToken(user: User, audience: TokenAudience = 'app') {
    const payload: IJwtPayload = { sub: user.id, role: user.role };
    return this.jwtService.signAsync(
      { ...payload, aud: audience },
      { expiresIn: this.accessTokenExpiresInFor(audience) },
    );
  }

  /**
   * El usuario del access token, si el token sigue sirviendo: la cuenta
   * existe, no está inactivada y el token se emitió después del último
   * "cerrar sesiones" (`tokensValidAfter`).
   */
  async userForAccessToken(payload: IJwtPayload): Promise<User | null> {
    const user = await this.prisma.user.findFirst({
      where: { id: payload.sub, inactivatedAt: null, anonymizedAt: null },
    });
    if (!user) return null;
    if (
      user.tokensValidAfter &&
      (payload.iat ?? 0) < Math.floor(user.tokensValidAfter.getTime() / 1000)
    ) {
      return null;
    }
    return user;
  }

  private hashToken(rawToken: string) {
    return createHash('sha256').update(rawToken).digest('hex');
  }

  private parseRefreshToken(presentedRefreshToken: string) {
    const separator = presentedRefreshToken.indexOf('.');
    const userId = presentedRefreshToken.slice(0, separator);
    const rawToken = presentedRefreshToken.slice(separator + 1);

    if (separator <= 0 || !rawToken) {
      throw new UnauthorizedException('Token inválido');
    }

    return { userId, rawToken };
  }

  /**
   * Un refresh token solo se encuentra en su audiencia: el de la app no sirve
   * en el backoffice ni al revés.
   */
  private async findRefreshToken(
    presentedRefreshToken: string,
    audience: TokenAudience = 'app',
  ): Promise<RefreshToken | null> {
    const { userId, rawToken } = this.parseRefreshToken(presentedRefreshToken);

    const token = await this.prisma.refreshToken.findUnique({
      where: { tokenHash: this.hashToken(rawToken) },
    });

    return token &&
      token.userId === userId &&
      token.audience === REFRESH_AUDIENCE[audience]
      ? token
      : null;
  }

  private isActive(token: RefreshToken) {
    return !token.rotatedAt && token.expiresAt > new Date();
  }

  /**
   * Vencimiento de una sesión nueva. En la app se cuenta de nuevo en cada
   * renovación; en el backoffice la rotación conserva el de la sesión, así que
   * dura `ADMIN_REFRESH_TOKEN_HOURS` desde el login aunque se renueve.
   */
  private newSessionExpiry(audience: TokenAudience): Date {
    const ms =
      audience === 'backoffice'
        ? this.config.getOrThrow<number>('admin.refreshTokenHours') *
          60 *
          60 *
          1000
        : this.config.getOrThrow<number>('jwt.refreshTokenExpiresDays') *
          24 *
          60 *
          60 *
          1000;
    return new Date(Date.now() + ms);
  }

  private async issueRefreshToken(
    db: Prisma.TransactionClient,
    userId: string,
    familyId: string,
    device: Device,
    audience: TokenAudience = 'app',
    expiresAt: Date = this.newSessionExpiry(audience),
  ) {
    const rawToken = randomBytes(64).toString('hex');

    const token = await db.refreshToken.create({
      data: {
        userId,
        familyId,
        tokenHash: this.hashToken(rawToken),
        expiresAt,
        deviceId: device.deviceId,
        deviceName: device.deviceName,
        audience: REFRESH_AUDIENCE[audience],
      },
    });

    return { token, refreshToken: `${userId}.${rawToken}` };
  }

  /**
   * Abre una sesión del backoffice: una familia nueva, sin dispositivo. Borra
   * de paso las sesiones vencidas del usuario.
   */
  async openBackofficeSession(user: User) {
    await this.prisma.refreshToken.deleteMany({
      where: { userId: user.id, expiresAt: { lte: new Date() } },
    });
    const { token, refreshToken } = await this.issueRefreshToken(
      this.prisma,
      user.id,
      randomUUID(),
      { deviceId: null, deviceName: 'Backoffice' },
      'backoffice',
    );
    return {
      accessToken: await this.signAccessToken(user, 'backoffice'),
      refreshToken,
      refreshTokenExpiresAt: token.expiresAt,
    };
  }

  private async createRefreshToken(userId: string, device: Device) {
    await this.prisma.refreshToken.deleteMany({
      where: {
        userId,
        OR: [
          { deviceId: device.deviceId, audience: RefreshTokenAudience.APP },
          { expiresAt: { lte: new Date() } },
        ],
      },
    });

    return this.issueRefreshToken(this.prisma, userId, randomUUID(), device);
  }

  private async handleRefreshTokenReuse(
    token: RefreshToken,
    context?: RequestContext,
  ): Promise<never> {
    const rotatedAgo = Date.now() - (token.rotatedAt?.getTime() ?? 0);

    if (rotatedAgo <= REFRESH_REUSE_GRACE_MS) {
      throw new UnauthorizedException('Refresh token ya utilizado');
    }

    await this.prisma.refreshToken.deleteMany({
      where: { familyId: token.familyId },
    });
    await this.authLog.record({
      event: AuthLogEvent.REFRESH_TOKEN_REUSED,
      userId: token.userId,
      deviceId: token.deviceId,
      deviceName: token.deviceName,
      context,
    });

    throw new UnauthorizedException(
      'La sesión se cerró por seguridad. Inicia sesión de nuevo.',
    );
  }

  async login(
    dto: LoginDto,
    context?: RequestContext,
  ): Promise<TokenResponseDto> {
    const credentials = await this.validateCredentials(
      dto.identifier,
      dto.password,
    );
    const { attemptedUserId, ambiguous } = credentials;
    let user = credentials.user;

    if (!user) {
      await this.authLog.record({
        event: AuthLogEvent.LOGIN_FAILED,
        userId: attemptedUserId,
        identifier: dto.identifier,
        reason: ambiguous
          ? AuthLogReason.AMBIGUOUS_IDENTIFIER
          : AuthLogReason.INVALID_CREDENTIALS,
        deviceId: dto.deviceId,
        deviceName: dto.deviceName,
        context,
      });

      if (ambiguous) {
        throw new UnauthorizedException(
          'Este dato corresponde a más de una cuenta. Inicia sesión con otro dato (correo, teléfono o documento).',
        );
      }
      throw new UnauthorizedException('Credenciales inválidas');
    }

    // La contraseña es correcta, pero la cuenta puede no estar activa. Si la
    // desactivó el propio usuario (o pidió eliminarla), puede reactivarla
    // repitiendo el login con `reactivate: true`.
    const state = this.accountLifecycle.loginState(user);
    if (state !== 'ACTIVE') {
      if (state === 'DISABLED' || !dto.reactivate) {
        await this.authLog.record({
          event: AuthLogEvent.LOGIN_FAILED,
          userId: user.id,
          identifier: dto.identifier,
          reason: AuthLogReason[`ACCOUNT_${state}`],
          deviceId: dto.deviceId,
          deviceName: dto.deviceName,
          context,
        });
        throw this.accountLifecycle.loginBlockedException(user, state);
      }
      user = await this.accountLifecycle.reactivate(user, context);
    }

    // Sin el correo verificado no se entra (si este entorno lo exige). Como
    // el estado de la cuenta, solo se dice después de comprobar la
    // contraseña. Se le envía un código de una vez: la app pasa directo a
    // pedírselo.
    if (this.emailVerification.isPending(user)) {
      await this.authLog.record({
        event: AuthLogEvent.LOGIN_FAILED,
        userId: user.id,
        identifier: dto.identifier,
        reason: AuthLogReason.EMAIL_NOT_VERIFIED,
        deviceId: dto.deviceId,
        deviceName: dto.deviceName,
        context,
      });
      this.emailVerification.sendCode(user.email!, context);
      throw new ForbiddenException({
        statusCode: 403,
        error: 'EMAIL_NOT_VERIFIED',
        message: `Confirma tu correo para entrar. Te enviamos un código a ${user.email}.`,
        email: user.email,
      });
    }

    const accessToken = await this.signAccessToken(user);
    const { token, refreshToken } = await this.createRefreshToken(user.id, {
      deviceId: dto.deviceId,
      deviceName: dto.deviceName,
    });

    await this.authLog.record({
      event: AuthLogEvent.LOGIN_SUCCESS,
      userId: user.id,
      deviceId: dto.deviceId,
      deviceName: dto.deviceName,
      context,
    });

    return {
      user: serializeUser(user),
      accessToken,
      accessTokenExpiresIn: this.accessTokenExpiresIn,
      refreshToken,
      refreshTokenExpiresAt: token.expiresAt.toISOString(),
      pendingLegalDocuments: await this.pendingLegalDocuments(user.id),
    };
  }

  async refreshTokens(
    presentedRefreshToken: string,
    deviceId?: string,
    context?: RequestContext,
  ): Promise<TokenResponseDto> {
    const { user, next } = await this.rotateRefreshToken(
      presentedRefreshToken,
      'app',
      {
        deviceId,
        context,
        assertUser: (candidate) => {
          // Una sesión abierta antes de exigir la verificación tampoco se
          // renueva.
          if (this.emailVerification.isPending(candidate)) {
            throw new UnauthorizedException(
              'Confirma tu correo para seguir usando la app. Inicia sesión de nuevo.',
            );
          }
        },
      },
    );

    return {
      user: serializeUser(user),
      accessToken: await this.signAccessToken(user),
      accessTokenExpiresIn: this.accessTokenExpiresIn,
      refreshToken: next.refreshToken,
      refreshTokenExpiresAt: next.token.expiresAt.toISOString(),
      pendingLegalDocuments: await this.pendingLegalDocuments(user.id),
    };
  }

  /**
   * Rotación del refresh token, la misma para la app y el backoffice: el
   * token usado deja de servir y se emite otro en la misma familia. Reusar
   * uno ya rotado (pasado el margen) cierra la familia.
   */
  async rotateRefreshToken(
    presentedRefreshToken: string,
    audience: TokenAudience,
    options: {
      deviceId?: string;
      context?: RequestContext;
      /** Reglas propias de cada audiencia; lanza si el usuario no puede seguir. */
      assertUser?: (user: User) => void;
    } = {},
  ) {
    const { deviceId, context, assertUser } = options;
    const token = await this.findRefreshToken(presentedRefreshToken, audience);

    if (
      !token ||
      token.expiresAt <= new Date() ||
      (deviceId !== undefined && token.deviceId !== deviceId)
    ) {
      throw new UnauthorizedException('Refresh token inválido o expirado');
    }

    if (token.rotatedAt) {
      return this.handleRefreshTokenReuse(token, context);
    }

    const user = await this.prisma.user.findFirst({
      where: { id: token.userId, inactivatedAt: null },
    });
    if (!user) throw new UnauthorizedException('Usuario no encontrado');
    assertUser?.(user);

    const next = await this.prisma.$transaction(async (tx) => {
      const { count } = await tx.refreshToken.updateMany({
        where: { id: token.id, rotatedAt: null },
        data: { rotatedAt: new Date() },
      });
      if (count === 0) {
        throw new UnauthorizedException('Refresh token ya utilizado');
      }

      await tx.refreshToken.deleteMany({
        where: {
          familyId: token.familyId,
          rotatedAt: { not: null },
          id: { not: token.id },
        },
      });

      return this.issueRefreshToken(
        tx,
        token.userId,
        token.familyId,
        { deviceId: token.deviceId, deviceName: token.deviceName },
        audience,
        audience === 'backoffice' ? token.expiresAt : undefined,
      );
    });

    return { user, next };
  }

  /**
   * Cierra todas las sesiones de la app de una cuenta, desde el backoffice:
   * borra sus refresh tokens de la app y, con `tokensValidAfter`, el access
   * token que tenga en uso deja de servir en la siguiente petición.
   * `tokensValidAfter` se pone en el segundo siguiente porque el `iat` del
   * JWT va en segundos: un token emitido en el mismo segundo tampoco sirve.
   */
  async revokeAppSessions(
    userId: string,
    context?: RequestContext,
    inTransaction?: (tx: Prisma.TransactionClient) => Promise<void>,
  ): Promise<{ closed: number }> {
    const validAfter = new Date((Math.floor(Date.now() / 1000) + 1) * 1000);
    const closed = await this.prisma.$transaction(async (tx) => {
      const { count } = await tx.refreshToken.deleteMany({
        where: { userId, audience: RefreshTokenAudience.APP },
      });
      await tx.user.update({
        where: { id: userId },
        data: { tokensValidAfter: validAfter },
      });
      await inTransaction?.(tx);
      return count;
    });

    await this.authLog.record({
      event: AuthLogEvent.LOGOUT_ALL_DEVICES,
      userId,
      reason: AuthLogReason.BY_ADMIN,
      context,
    });
    return { closed };
  }

  /**
   * Cierra la sesión (la familia) de un refresh token activo de esa
   * audiencia. Devuelve el token, o `null` si no había sesión que cerrar.
   */
  async closeSession(
    presentedRefreshToken: string,
    audience: TokenAudience,
  ): Promise<RefreshToken | null> {
    const found = await this.findRefreshToken(presentedRefreshToken, audience);
    if (!found || !this.isActive(found)) return null;
    await this.prisma.refreshToken.deleteMany({
      where: { familyId: found.familyId },
    });
    return found;
  }

  async logout(
    presentedRefreshToken: string,
    allDevices = false,
    context?: RequestContext,
  ): Promise<{ message: string }> {
    if (!presentedRefreshToken) {
      throw new BadRequestException('Refresh token no enviado');
    }

    const found = await this.findRefreshToken(presentedRefreshToken);
    const token = found && this.isActive(found) ? found : null;

    if (allDevices) {
      if (!token) {
        throw new UnauthorizedException('Refresh token inválido o expirado');
      }
      await this.prisma.refreshToken.deleteMany({
        where: { userId: token.userId },
      });
      await this.authLog.record({
        event: AuthLogEvent.LOGOUT_ALL_DEVICES,
        userId: token.userId,
        deviceId: token.deviceId,
        deviceName: token.deviceName,
        context,
      });
      return { message: 'Sesiones cerradas en todos los dispositivos' };
    }

    if (!token) {
      return {
        message: 'Logout realizado (token no encontrado o ya eliminado)',
      };
    }

    await this.prisma.refreshToken.deleteMany({
      where: { familyId: token.familyId },
    });
    await this.authLog.record({
      event: AuthLogEvent.LOGOUT,
      userId: token.userId,
      deviceId: token.deviceId,
      deviceName: token.deviceName,
      context,
    });
    return { message: 'Logout realizado' };
  }

  private async pendingLegalDocuments(userId: string) {
    const pending = await this.legalService.getPendingDocuments(userId);
    return pending.map(({ id, type, version, title }) => ({
      id,
      type,
      version,
      title,
    }));
  }

  async getUserSafeById(id: string): Promise<UserSafe | null> {
    const user = await this.prisma.user.findFirst({
      where: { id, inactivatedAt: null },
      select: userSafeSelect,
    });
    if (!user) return null;

    return user;
  }
}
