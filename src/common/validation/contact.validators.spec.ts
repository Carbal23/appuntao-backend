import 'reflect-metadata';
import { plainToInstance } from 'class-transformer';
import { validateSync } from 'class-validator';
import {
  documentNumberError,
  IsColombianPhone,
  IsDocumentNumber,
  IsPersonName,
  IsRequiredEmail,
  IsStrongPassword,
  normalizeDocumentNumber,
  normalizeEmail,
  normalizePhone,
} from './contact.validators';

/**
 * La normalización y validación de correo, teléfono, documento, nombre y
 * contraseña. La usan el registro, los clientes, las invitaciones y el login:
 * si cambia, el mismo dato podría quedar guardado de dos formas.
 */

class Sample {
  @IsPersonName()
  firstName!: string;

  @IsRequiredEmail()
  email!: string;

  @IsColombianPhone()
  phone!: string;

  documentType?: string;

  @IsDocumentNumber()
  documentNumber!: string;

  @IsStrongPassword()
  password!: string;
}

const VALID = {
  firstName: 'Ana',
  email: 'ana@test.co',
  phone: '3001234567',
  documentType: 'CC',
  documentNumber: '1032876',
  password: 'Clave2026',
};

/** Transforma y valida como el ValidationPipe; devuelve el objeto y los campos con error. */
function check(overrides: Record<string, unknown>) {
  const instance = plainToInstance(Sample, { ...VALID, ...overrides });
  const errors = validateSync(instance).map((e) => e.property);
  return { instance, errors };
}

describe('normalización', () => {
  it.each([
    ['  Juan@Correo.COM ', 'juan@correo.com'],
    [42, 42],
  ])('normalizeEmail(%p) → %p', (value, expected) => {
    expect(normalizeEmail(value)).toBe(expected);
  });

  it.each([
    ['+57 300 123 4567', '3001234567'],
    ['300-123-4567', '3001234567'],
    ['(601) 234 5678', '6012345678'],
    ['573001234567', '3001234567'],
    // Sin el 57 delante no se recorta, aunque tenga 12 dígitos.
    ['123456789012', '123456789012'],
  ])('normalizePhone(%p) → %p', (value, expected) => {
    expect(normalizePhone(value)).toBe(expected);
  });

  it.each([
    ['1.032.876.361', 'CC', '1032876361'],
    ['900.123.456-7', 'NIT', '9001234567'],
    ['ab-12 34', 'FOREIGNER', 'AB1234'],
    ['ab.12', undefined, 'AB12'],
  ])('normalizeDocumentNumber(%p, %p) → %p', (value, type, expected) => {
    expect(normalizeDocumentNumber(value, type)).toBe(expected);
  });
});

describe('documentNumberError', () => {
  it.each([
    ['CC', '123456', null],
    ['CC', '12345', 'La cédula debe tener entre 6 y 10 dígitos'],
    ['CC', '12345678901', 'La cédula debe tener entre 6 y 10 dígitos'],
    ['NIT', '900123456', null],
    ['NIT', '9001234567', null],
    [
      'NIT',
      '1032876',
      'El NIT debe tener 9 dígitos, o 10 con el dígito de verificación',
    ],
    ['FOREIGNER', 'AB1', null],
    [
      'FOREIGNER',
      'AB',
      'El documento de extranjería debe tener entre 3 y 20 letras o números',
    ],
    [undefined, 'cualquier cosa', null],
  ])('%s %s → %p', (type, number, expected) => {
    expect(documentNumberError(type, number)).toBe(expected);
  });
});

describe('decoradores', () => {
  it('un objeto válido pasa y queda normalizado', () => {
    const { instance, errors } = check({
      firstName: '  María José ',
      email: ' Ana@Test.CO ',
      phone: '+57 300 123 4567',
      documentNumber: '1.032.876',
    });

    expect(errors).toEqual([]);
    expect(instance).toMatchObject({
      firstName: 'María José',
      email: 'ana@test.co',
      phone: '3001234567',
      documentNumber: '1032876',
    });
  });

  it.each([
    ['firstName', 'Ana2'],
    ['firstName', '   '],
    ['firstName', 'a'.repeat(61)],
    ['email', ''],
    ['email', 'sin-arroba'],
    ['email', `${'a'.repeat(250)}@x.co`],
    ['phone', '12345'],
    ['phone', '2001234567'],
    ['documentNumber', '12AB45'],
    ['password', 'corta1'],
    ['password', 'sololetras'],
    ['password', '12345678'],
    ['password', `${'ñ'.repeat(36)}1`],
  ])('%s = %p no pasa', (field, value) => {
    expect(check({ [field]: value }).errors).toEqual([field]);
  });

  it('el número de documento se valida con el tipo del mismo objeto', () => {
    expect(
      check({ documentType: 'NIT', documentNumber: '1032876' }).errors,
    ).toEqual(['documentNumber']);
    expect(
      check({ documentType: 'FOREIGNER', documentNumber: 'ab-123' }).errors,
    ).toEqual([]);
    expect(
      check({ documentType: undefined, documentNumber: 'X-1' }).errors,
    ).toEqual([]);
  });

  it('nombres con tildes, ñ, apóstrofo, punto y guion pasan', () => {
    for (const firstName of ["D'Angelo", 'Ñuñez', 'Ma. José', 'Ana-Lucía']) {
      expect(check({ firstName }).errors).toEqual([]);
    }
  });
});
