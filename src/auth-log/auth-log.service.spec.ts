import { Logger } from '@nestjs/common';
import { AuthLogEvent } from '@prisma/client';
import { PrismaService } from 'src/prisma/prisma.service';
import {
  AuthLogService,
  safeIdentifier,
  UNRECOGNIZED_IDENTIFIER,
} from './auth-log.service';

/**
 * Qué se guarda de lo que alguien escribió al entrar, y que un fallo al
 * escribir el evento no tumbe la petición.
 */
describe('safeIdentifier', () => {
  it('de una cuenta existente se guarda normalizado, sea lo que sea', () => {
    expect(safeIdentifier(' +57 300 123 4567 ', true)).toBe('3001234567');
    expect(safeIdentifier('AB-1234', true)).toBe('ab1234');
  });

  it('sin cuenta, un correo o solo dígitos se guardan', () => {
    expect(safeIdentifier('Nadie@Correo.CO', false)).toBe('nadie@correo.co');
    expect(safeIdentifier('1.032.876', false)).toBe('1032876');
  });

  it('sin cuenta, lo que podría ser una contraseña no se guarda', () => {
    for (const value of ['MiClave2026', 'clave segura', 'AB1234', '12345']) {
      expect(safeIdentifier(value, false)).toBe(UNRECOGNIZED_IDENTIFIER);
    }
  });

  it('vacío no guarda nada', () => {
    expect(safeIdentifier(undefined, false)).toBeUndefined();
    expect(safeIdentifier('   ', true)).toBeUndefined();
  });
});

describe('AuthLogService.record', () => {
  it('guarda el evento con el identificador seguro y los datos del dispositivo', async () => {
    const create = jest.fn().mockResolvedValue({});
    const service = new AuthLogService({
      authLog: { create },
    } as unknown as PrismaService);

    await service.record({
      event: AuthLogEvent.LOGIN_FAILED,
      identifier: 'MiClave2026',
      deviceId: 'device-1',
      context: { ipAddress: '10.0.0.1', userAgent: 'app' },
    });

    expect(create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        event: AuthLogEvent.LOGIN_FAILED,
        userId: null,
        identifier: UNRECOGNIZED_IDENTIFIER,
        deviceId: 'device-1',
        deviceName: null,
        ipAddress: '10.0.0.1',
        userAgent: 'app',
      }) as unknown,
    });
  });

  it('si la base falla, lo deja en el log del servidor y no lanza', async () => {
    const error = jest.spyOn(Logger.prototype, 'error').mockImplementation();
    const service = new AuthLogService({
      authLog: { create: jest.fn().mockRejectedValue(new Error('caída')) },
    } as unknown as PrismaService);

    await expect(
      service.record({ event: AuthLogEvent.LOGIN_SUCCESS, userId: 'u1' }),
    ).resolves.toBeUndefined();
    expect(error).toHaveBeenCalled();
    error.mockRestore();
  });
});
