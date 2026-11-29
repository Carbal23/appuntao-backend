import {
  applyDecorators,
  CanActivate,
  ExecutionContext,
  ForbiddenException,
  Injectable,
  SetMetadata,
  UseGuards,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { AuthGuard } from '@nestjs/passport';
import { ApiBearerAuth, ApiResponse } from '@nestjs/swagger';
import type { Role } from '@prisma/client';
import { AdminPermission, hasPermission } from '../admin-permissions';

export const ADMIN_PERMISSION_KEY = 'adminPermission';

/** Exige el access token del backoffice (`aud: 'backoffice'`). */
@Injectable()
export class AdminJwtGuard extends AuthGuard('admin-jwt') {}

/** Exige que el rol de la cuenta tenga el permiso que declara la ruta. */
@Injectable()
export class AdminPermissionGuard implements CanActivate {
  constructor(private readonly reflector: Reflector) {}

  canActivate(context: ExecutionContext): boolean {
    const permission = this.reflector.getAllAndOverride<
      AdminPermission | undefined
    >(ADMIN_PERMISSION_KEY, [context.getHandler(), context.getClass()]);

    const { user } = context
      .switchToHttp()
      .getRequest<{ user?: { role: Role } }>();
    if (!user) return false;
    if (permission && !hasPermission(user.role, permission)) {
      throw new ForbiddenException('No tienes permiso para esta acción');
    }
    return true;
  }
}

/**
 * Ruta del backoffice. Sin permiso, basta con tener sesión del backoffice
 * (por ejemplo, `GET /admin/auth/me`).
 */
export function AdminRoute(permission?: AdminPermission) {
  return applyDecorators(
    SetMetadata(ADMIN_PERMISSION_KEY, permission),
    UseGuards(AdminJwtGuard, AdminPermissionGuard),
    ApiBearerAuth('admin-access-token'),
    ApiResponse({ status: 401, description: 'Sin sesión del backoffice' }),
    ApiResponse({ status: 403, description: 'Sin permiso' }),
  );
}
