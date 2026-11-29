import { Injectable, UnauthorizedException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { AuthLogEvent, User } from '@prisma/client';
import { AccountLifecycleService } from 'src/account-lifecycle/account-lifecycle.service';
import { AuthLogService } from 'src/auth-log/auth-log.service';
import { AuthLogReason, RequestContext } from 'src/auth-log/auth-log.types';
import { AuthService } from 'src/auth/auth.service';
import { EmailVerificationService } from 'src/email-verification/email-verification.service';
import type { UserSafe } from 'src/users/user.select';
import { BACKOFFICE_ROLES, permissionsFor } from '../admin-permissions';
import {
  AdminLoginDto,
  AdminProfileDto,
  AdminSessionResponseDto,
} from './dto/admin-auth.dto';

/** Un único mensaje para todo rechazo del login: no delata nada. */
const INVALID_CREDENTIALS = 'Credenciales inválidas';

export type AdminSession = AdminSessionResponseDto & {
  /** Va en la cookie, nunca en el cuerpo de la respuesta. */
  refreshToken: string;
};

/**
 * Login y sesión del backoffice. Usa las mismas cuentas, contraseñas y
 * rotación de refresh tokens que la app (`AuthService`), con tokens de
 * audiencia `backoffice`. Ver docs/backoffice/etapa-1.md#sesión-del-backoffice.
 */
@Injectable()
export class AdminAuthService {
  constructor(
    private readonly authService: AuthService,
    private readonly authLog: AuthLogService,
    private readonly accountLifecycle: AccountLifecycleService,
    private readonly emailVerification: EmailVerificationService,
    private readonly config: ConfigService,
  ) {}

  /**
   * Contraseña equivocada, cuenta que no es ADMIN, cuenta no activa o correo
   * sin verificar: todo responde el mismo 401. Quien no es ADMIN no se entera
   * de que el backoffice existe ni de que su contraseña era correcta. El
   * motivo real queda en `AuthLog`.
   */
  async login(
    dto: AdminLoginDto,
    context?: RequestContext,
  ): Promise<AdminSession> {
    const { user, attemptedUserId, ambiguous } =
      await this.authService.checkCredentials(dto.email, dto.password);

    const reason = user
      ? this.rejectionReason(user)
      : ambiguous
        ? AuthLogReason.AMBIGUOUS_IDENTIFIER
        : AuthLogReason.INVALID_CREDENTIALS;

    if (!user || reason) {
      await this.authLog.record({
        event: AuthLogEvent.BACKOFFICE_LOGIN_FAILED,
        userId: user?.id ?? attemptedUserId,
        identifier: dto.email,
        reason: reason ?? undefined,
        context,
      });
      throw new UnauthorizedException(INVALID_CREDENTIALS);
    }

    const session = await this.authService.openBackofficeSession(user);
    await this.authLog.record({
      event: AuthLogEvent.BACKOFFICE_LOGIN_SUCCESS,
      userId: user.id,
      context,
    });

    return {
      accessToken: session.accessToken,
      accessTokenExpiresIn: this.accessTokenExpiresIn,
      sessionExpiresAt: session.refreshTokenExpiresAt.toISOString(),
      refreshToken: session.refreshToken,
      admin: this.profile(user),
    };
  }

  async refresh(
    presentedRefreshToken: string | undefined,
    context?: RequestContext,
  ): Promise<AdminSession> {
    if (!presentedRefreshToken) {
      throw new UnauthorizedException('No hay sesión del backoffice');
    }
    const { user, next } = await this.authService.rotateRefreshToken(
      presentedRefreshToken,
      'backoffice',
      {
        context,
        assertUser: (candidate) => {
          if (this.rejectionReason(candidate)) {
            throw new UnauthorizedException('No hay sesión del backoffice');
          }
        },
      },
    );

    return {
      accessToken: await this.authService.signAccessToken(user, 'backoffice'),
      accessTokenExpiresIn: this.accessTokenExpiresIn,
      sessionExpiresAt: next.token.expiresAt.toISOString(),
      refreshToken: next.refreshToken,
      admin: this.profile(user),
    };
  }

  /** Siempre responde lo mismo: el resultado es que no queda sesión. */
  async logout(
    presentedRefreshToken: string | undefined,
    context?: RequestContext,
  ): Promise<{ message: string }> {
    if (presentedRefreshToken) {
      const closed = await this.authService
        .closeSession(presentedRefreshToken, 'backoffice')
        .catch(() => null);
      if (closed) {
        await this.authLog.record({
          event: AuthLogEvent.BACKOFFICE_LOGOUT,
          userId: closed.userId,
          context,
        });
      }
    }
    return { message: 'Sesión cerrada' };
  }

  profile(user: User | UserSafe): AdminProfileDto {
    return {
      id: user.id,
      firstName: user.firstName,
      lastName: user.lastName,
      email: user.email,
      role: user.role,
      permissions: [...permissionsFor(user.role)],
    };
  }

  private get accessTokenExpiresIn(): string {
    return this.authService.accessTokenExpiresInFor('backoffice');
  }

  /** Por qué esta cuenta no puede usar el backoffice, o `null` si puede. */
  private rejectionReason(user: User): AuthLogReason | null {
    if (!BACKOFFICE_ROLES.includes(user.role)) return AuthLogReason.NOT_ADMIN;
    const state = this.accountLifecycle.loginState(user);
    if (state !== 'ACTIVE') return AuthLogReason[`ACCOUNT_${state}`];
    if (user.anonymizedAt) return AuthLogReason.ACCOUNT_DISABLED;
    if (this.emailVerification.isPending(user)) {
      return AuthLogReason.EMAIL_NOT_VERIFIED;
    }
    return null;
  }

  /** Para la cookie: `ConfigService` ya validó los valores al arrancar. */
  cookieOptions() {
    return {
      httpOnly: true,
      secure: this.config.getOrThrow<boolean>('admin.cookieSecure'),
      sameSite: this.config.getOrThrow<'strict' | 'lax' | 'none'>(
        'admin.cookieSameSite',
      ),
      path: ADMIN_COOKIE_PATH,
    };
  }
}

export const ADMIN_REFRESH_COOKIE = 'appuntao_admin_rt';
export const ADMIN_COOKIE_PATH = '/api/admin/auth';
