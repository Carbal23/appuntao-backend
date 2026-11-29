import { registerAs } from '@nestjs/config';

export type CookieSameSite = 'strict' | 'lax' | 'none';

const SAME_SITE_VALUES: CookieSameSite[] = ['strict', 'lax', 'none'];

/** Orígenes web permitidos (`CORS_ORIGINS`, separados por comas). */
export function parseCorsOrigins(value: string | undefined): string[] {
  return (value ?? '')
    .split(',')
    .map((origin) => origin.trim().replace(/\/+$/, ''))
    .filter(Boolean);
}

/**
 * Sesión del backoffice. Ver docs/backoffice/etapa-1.md#sesión-del-backoffice.
 */
export default registerAs('admin', () => {
  const sameSite = (process.env.ADMIN_COOKIE_SAMESITE || 'strict')
    .trim()
    .toLowerCase() as CookieSameSite;
  if (!SAME_SITE_VALUES.includes(sameSite)) {
    throw new Error('ADMIN_COOKIE_SAMESITE debe ser strict, lax o none');
  }

  const refreshTokenHours = parseInt(
    process.env.ADMIN_REFRESH_TOKEN_HOURS || '8',
    10,
  );
  if (!Number.isInteger(refreshTokenHours) || refreshTokenHours < 1) {
    throw new Error('ADMIN_REFRESH_TOKEN_HOURS debe ser un entero mayor que 0');
  }

  return {
    jwtExpiresIn: process.env.ADMIN_JWT_EXPIRES_IN || '15m',
    refreshTokenHours,
    cookieSameSite: sameSite,
    // `SameSite=None` solo lo aceptan los navegadores con `Secure`.
    cookieSecure:
      (process.env.NODE_ENV || 'local') !== 'local' || sameSite === 'none',
    corsOrigins: parseCorsOrigins(process.env.CORS_ORIGINS),
  };
});
