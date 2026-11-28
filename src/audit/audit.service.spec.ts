import { Logger } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from 'src/prisma/prisma.service';
import { AuditService } from './audit.service';
import { AuditAction } from './audit.types';

/**
 * Las dos formas de auditar: dentro de una transacción (un fallo la revierte)
 * o de mejor esfuerzo (un fallo solo queda en el log del servidor).
 */
describe('AuditService.log', () => {
  const params = {
    userId: 'user-1',
    action: AuditAction.DEBT_CREATED,
    entity: 'Debt',
    entityId: 'debt-1',
    meta: { amount: 10 },
  };

  it('con tx escribe en la transacción y no en la conexión normal', async () => {
    const prismaCreate = jest.fn();
    const txCreate = jest.fn().mockResolvedValue({});
    const service = new AuditService({
      auditLog: { create: prismaCreate },
    } as unknown as PrismaService);

    await service.log(params, {
      auditLog: { create: txCreate },
    } as unknown as Prisma.TransactionClient);

    expect(txCreate).toHaveBeenCalledWith({ data: params });
    expect(prismaCreate).not.toHaveBeenCalled();
  });

  it('con tx, un fallo se propaga para que la transacción se revierta', async () => {
    const service = new AuditService({} as PrismaService);

    await expect(
      service.log(params, {
        auditLog: { create: jest.fn().mockRejectedValue(new Error('caída')) },
      } as unknown as Prisma.TransactionClient),
    ).rejects.toThrow('caída');
  });

  it('sin tx, un fallo no lanza: queda en el log del servidor', async () => {
    const error = jest.spyOn(Logger.prototype, 'error').mockImplementation();
    const service = new AuditService({
      auditLog: { create: jest.fn().mockRejectedValue(new Error('caída')) },
    } as unknown as PrismaService);

    await expect(service.log(params)).resolves.toBeUndefined();
    expect(error).toHaveBeenCalledWith(
      `No se pudo registrar la auditoría ${AuditAction.DEBT_CREATED}`,
      expect.any(String),
    );
    error.mockRestore();
  });
});
