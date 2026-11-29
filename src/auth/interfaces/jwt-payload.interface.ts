export interface IJwtPayload {
  sub: string;
  role: string;
  /**
   * `app` o `backoffice`. Los tokens de la app emitidos antes de que existiera
   * no lo traen: la app los acepta hasta que vencen.
   */
  aud?: string;
  iat?: number;
  exp?: number;
}
