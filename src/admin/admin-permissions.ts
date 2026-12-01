import { Role } from '@prisma/client';

/**
 * Permisos del backoffice. Cada ruta de `/api/admin/*` declara el que
 * necesita con `@AdminRoute(...)`. Ver docs/backoffice/etapa-1.md#permisos
 * y docs/backoffice/etapa-2.md#permisos.
 */
export enum AdminPermission {
  PEOPLE_READ = 'people:read',
  PEOPLE_UPDATE = 'people:update',
  PEOPLE_STATUS = 'people:status',
  PEOPLE_SESSIONS = 'people:sessions',
  DATA_REQUESTS_READ = 'data-requests:read',
  DATA_REQUESTS_MANAGE = 'data-requests:manage',
  LEGAL_READ = 'legal:read',
  LEGAL_PUBLISH = 'legal:publish',
}

/**
 * Qué puede hacer cada rol de plataforma en el backoffice. Un rol que no está
 * aquí (`USER`) no entra. Para agregar `SUPPORT` basta con sumarlo al enum
 * `Role` y darle aquí sus permisos.
 */
export const ROLE_PERMISSIONS: Partial<
  Record<Role, readonly AdminPermission[]>
> = {
  [Role.ADMIN]: Object.values(AdminPermission),
};

/** Los roles que pueden entrar al backoffice. */
export const BACKOFFICE_ROLES = Object.keys(ROLE_PERMISSIONS) as Role[];

export function permissionsFor(role: Role): readonly AdminPermission[] {
  return ROLE_PERMISSIONS[role] ?? [];
}

export function hasPermission(role: Role, permission: AdminPermission) {
  return permissionsFor(role).includes(permission);
}
