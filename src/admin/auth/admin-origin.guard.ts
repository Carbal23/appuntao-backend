import {
  CanActivate,
  ExecutionContext,
  ForbiddenException,
  Injectable,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { Request } from 'express';

/**
 * Protección contra CSRF en las rutas que usan la cookie del backoffice
 * (login, refresh, logout). Un navegador siempre envía `Origin` en un POST:
 * si viene, tiene que estar en `CORS_ORIGINS`. Sin `Origin` la petición no
 * viene de un navegador (curl, pruebas) y no hay cookie ajena que abusar.
 */
@Injectable()
export class AdminOriginGuard implements CanActivate {
  constructor(private readonly config: ConfigService) {}

  canActivate(context: ExecutionContext): boolean {
    const origin = context.switchToHttp().getRequest<Request>().headers.origin;
    if (!origin) return true;

    const allowed = this.config.get<string[]>('admin.corsOrigins') ?? [];
    if (!allowed.includes(origin.replace(/\/+$/, ''))) {
      throw new ForbiddenException('Origen no permitido');
    }
    return true;
  }
}
