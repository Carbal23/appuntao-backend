import { DataRequestStatus, DataRequestType } from '@prisma/client';
import {
  addBusinessDays,
  dueDateFor,
  formatLongDate,
  isActionable,
} from './data-request.rules';

/** Una hora de Bogotá (UTC−5) como Date. */
const bogota = (iso: string) => new Date(`${iso}-05:00`);

describe('data-request.rules', () => {
  describe('addBusinessDays', () => {
    it('salta sábados y domingos', () => {
      // Viernes 27 de noviembre de 2026 → +1 hábil = lunes 30.
      const due = addBusinessDays(bogota('2026-11-27T10:00:00'), 1);
      expect(due.toISOString()).toBe(
        bogota('2026-11-30T23:59:59.999').toISOString(),
      );
    });

    it('cuenta desde el día en Bogotá, no en UTC', () => {
      // Domingo 29 a las 9 p. m. en Bogotá ya es lunes 30 en UTC; +1 hábil
      // tiene que ser el lunes 30, no el martes.
      const due = addBusinessDays(bogota('2026-11-29T21:00:00'), 1);
      expect(formatLongDate(due)).toBe('30 de noviembre de 2026');
    });

    it('10 hábiles desde un lunes terminan el lunes dos semanas después', () => {
      const due = addBusinessDays(bogota('2026-11-30T08:00:00'), 10);
      expect(formatLongDate(due)).toBe('14 de diciembre de 2026');
    });
  });

  it('usa 10 días hábiles para consultas y 15 para reclamos', () => {
    const from = bogota('2026-11-30T08:00:00');
    expect(formatLongDate(dueDateFor(DataRequestType.ACCESS, from))).toBe(
      '14 de diciembre de 2026',
    );
    expect(formatLongDate(dueDateFor(DataRequestType.DELETION, from))).toBe(
      '21 de diciembre de 2026',
    );
  });

  it('solo se actúa sobre solicitudes abiertas o en curso', () => {
    expect(isActionable(DataRequestStatus.OPEN)).toBe(true);
    expect(isActionable(DataRequestStatus.IN_PROGRESS)).toBe(true);
    expect(isActionable(DataRequestStatus.PENDING_VERIFICATION)).toBe(false);
    expect(isActionable(DataRequestStatus.RESOLVED)).toBe(false);
    expect(isActionable(DataRequestStatus.REJECTED)).toBe(false);
  });
});
