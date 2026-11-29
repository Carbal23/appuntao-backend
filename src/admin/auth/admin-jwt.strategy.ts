import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { PassportStrategy } from '@nestjs/passport';
import { Strategy, StrategyOptions } from 'passport-jwt';
import type { Request } from 'express';
import { AuthService } from 'src/auth/auth.service';
import type { IJwtPayload } from 'src/auth/interfaces/jwt-payload.interface';
import { toUserSafe, UserSafe } from 'src/users/user.select';
import { BACKOFFICE_ROLES } from '../admin-permissions';

/**
 * Access token del backoffice: solo acepta `aud: 'backoffice'`. Como en la
 * app, la cuenta se lee de la base en cada petición: si deja de ser ADMIN, se
 * desactiva o le cierran las sesiones, pierde el acceso de inmediato.
 */
@Injectable()
export class AdminJwtStrategy extends PassportStrategy(Strategy, 'admin-jwt') {
  constructor(
    config: ConfigService,
    private readonly authService: AuthService,
  ) {
    const options: StrategyOptions = {
      jwtFromRequest: (req: Request): string | null => {
        const header = req.headers.authorization;
        return header?.startsWith('Bearer ') ? header.slice(7) : null;
      },
      secretOrKey: config.getOrThrow<string>('jwt.secret'),
      audience: 'backoffice',
      ignoreExpiration: false,
    };
    // eslint-disable-next-line @typescript-eslint/no-unsafe-call
    super(options);
  }

  async validate(payload: IJwtPayload): Promise<UserSafe | null> {
    if (payload.aud !== 'backoffice') return null;
    const user = await this.authService.userForAccessToken(payload);
    if (!user || !BACKOFFICE_ROLES.includes(user.role)) return null;
    return toUserSafe(user);
  }
}
