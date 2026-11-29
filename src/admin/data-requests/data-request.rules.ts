import { DataRequestStatus, DataRequestType } from '@prisma/client';

/**
 * Reglas de las solicitudes de datos de la Ley 1581. Ver
 * docs/backoffice/etapa-1.md#solicitudes-de-datos.
 */

/**
 * Días hábiles para responder (Ley 1581, artículos 14 y 15): 10 para una
 * consulta y 15 para un reclamo (corregir, suprimir, revocar, otro).
 */
export const RESPONSE_BUSINESS_DAYS: Record<DataRequestType, number> = {
  [DataRequestType.ACCESS]: 10,
  [DataRequestType.RECTIFICATION]: 15,
  [DataRequestType.DELETION]: 15,
  [DataRequestType.REVOCATION]: 15,
  [DataRequestType.OTHER]: 15,
};

/** Colombia no tiene horario de verano: siempre UTC−5. */
const BOGOTA_OFFSET_MS = -5 * 60 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * El final del día (hora de Colombia) que cae `days` días hábiles después de
 * `from`, contando de lunes a viernes. **No descuenta festivos**: así la
 * fecha queda igual o antes que el plazo legal real, nunca después.
 */
export function addBusinessDays(from: Date, days: number): Date {
  // Se trabaja con la fecha "de pared" de Bogotá expresada en UTC.
  const local = new Date(from.getTime() + BOGOTA_OFFSET_MS);
  const cursor = new Date(
    Date.UTC(local.getUTCFullYear(), local.getUTCMonth(), local.getUTCDate()),
  );
  let added = 0;
  while (added < days) {
    cursor.setUTCDate(cursor.getUTCDate() + 1);
    const weekday = cursor.getUTCDay();
    if (weekday !== 0 && weekday !== 6) added++;
  }
  // 23:59:59.999 de ese día en Bogotá.
  return new Date(cursor.getTime() + DAY_MS - 1 - BOGOTA_OFFSET_MS);
}

export function dueDateFor(type: DataRequestType, from: Date): Date {
  return addBusinessDays(from, RESPONSE_BUSINESS_DAYS[type]);
}

/** Estados desde los que se puede tomar, resolver o rechazar. */
export const ACTIONABLE_STATUSES: DataRequestStatus[] = [
  DataRequestStatus.OPEN,
  DataRequestStatus.IN_PROGRESS,
];

export function isActionable(status: DataRequestStatus): boolean {
  return ACTIONABLE_STATUSES.includes(status);
}

/** Fecha larga en español, hora de Colombia: "13 de diciembre de 2026". */
export function formatLongDate(date: Date): string {
  return new Intl.DateTimeFormat('es-CO', {
    dateStyle: 'long',
    timeZone: 'America/Bogota',
  }).format(date);
}
