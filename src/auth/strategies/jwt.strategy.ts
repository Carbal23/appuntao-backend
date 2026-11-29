import { Injectable } from '@nestjs/common';
import { PassportStrategy } from '@nestjs/passport';
import { Strategy, StrategyOptions } from 'passport-jwt';
import { ConfigService } from '@nestjs/config';
import { AuthService } from '../auth.service';
import { Request } from 'express';
import { IJwtPayload } from '../interfaces/jwt-payload.interface';
import { toUserSafe, UserSafe } from 'src/users/user.select';
@Injectable()
export class JwtStrategy extends PassportStrategy(Strategy, 'jwt') {
  constructor(
    private readonly config: ConfigService,
    private readonly authService: AuthService,
  ) {
    const jwtFromRequest = (req: Request): string | null => {
      const authHeader = req.headers.authorization;
      if (authHeader?.startsWith('Bearer ')) {
        return authHeader.split(' ')[1];
      }
      return null;
    };

    const options: StrategyOptions = {
      jwtFromRequest,
      secretOrKey: config.get<string>('jwt.secret'),
      ignoreExpiration: false,
    };

    // eslint-disable-next-line @typescript-eslint/no-unsafe-call
    super(options);
  }

  /**
   * Un token del backoffice no sirve en la app. Tampoco uno emitido antes de
   * que un ADMIN cerrara las sesiones de la cuenta.
   */
  async validate(payload: IJwtPayload): Promise<UserSafe | null> {
    if (payload.aud !== undefined && payload.aud !== 'app') return null;
    const user = await this.authService.userForAccessToken(payload);
    return user && toUserSafe(user);
  }
}
