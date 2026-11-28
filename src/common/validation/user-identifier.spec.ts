import {
  normalizeLoginIdentifier,
  userIdentifierConditions,
} from './user-identifier';

/**
 * Cómo se reconoce lo que alguien escribe al entrar. El límite de intentos
 * cuenta por `normalizeLoginIdentifier`: si dos formas del mismo dato dieran
 * distinto, el límite se esquivaría cambiando cómo se escribe.
 */
describe('normalizeLoginIdentifier', () => {
  it('el mismo celular escrito de cualquier forma da lo mismo', () => {
    const forms = [
      '3001234567',
      '300 123 4567',
      '+57 300 123 4567',
      '300-123-4567',
      '(300) 123.4567',
      ' 573001234567 ',
    ];
    expect(new Set(forms.map(normalizeLoginIdentifier))).toEqual(
      new Set(['3001234567']),
    );
  });

  it('el correo va en minúsculas y sin espacios, sin tocar lo demás', () => {
    expect(normalizeLoginIdentifier(' Ana.Perez+1@Correo.CO ')).toBe(
      'ana.perez+1@correo.co',
    );
  });

  it('la cédula pierde los puntos', () => {
    expect(normalizeLoginIdentifier('1.032.876.361')).toBe('1032876361');
  });
});

describe('userIdentifierConditions', () => {
  it('un correo busca por correo (normalizado) y por documento', () => {
    expect(userIdentifierConditions(' Ana@Correo.co ')).toEqual([
      { email: 'ana@correo.co' },
      {
        documentNumber: {
          in: ['Ana@Correo.co', 'ANA@CORREOCO'],
        },
      },
    ]);
  });

  it('un celular busca por celular de 10 dígitos y por documento', () => {
    const conditions = userIdentifierConditions('+57 300 123 4567');
    expect(conditions).toContainEqual({ phone: '3001234567' });
    expect(conditions).toContainEqual({
      documentNumber: {
        in: expect.arrayContaining(['573001234567']) as unknown,
      },
    });
  });

  it('una cédula con puntos se busca tal cual y solo con dígitos, y no como celular', () => {
    const conditions = userIdentifierConditions('1.032.876');
    expect(conditions).toEqual([
      { documentNumber: { in: ['1.032.876', '1032876'] } },
    ]);
  });

  it('un documento de extranjería se busca también en mayúsculas', () => {
    expect(userIdentifierConditions('ab-1234')).toEqual([
      { documentNumber: { in: ['ab-1234', '1234', 'AB1234'] } },
    ]);
  });
});
