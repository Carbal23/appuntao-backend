import { BadRequestException, ConflictException } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { Prisma } from '@prisma/client';
import { AuditService } from 'src/audit/audit.service';
import { PrismaService } from 'src/prisma/prisma.service';
import { DebtorsService } from './debtors.service';
import { buildDebtorWhere } from './utils/build-debtor-where.util';

/**
 * Reglas del service sin base de datos. El SQL, los bloqueos y los filtros
 * contra datos reales están en test/debtors.db-spec.ts.
 */

function setup() {
  const calls: string[] = [];
  const debtorFindFirst = jest.fn();
  const debtorFindMany = jest.fn();
  const debtorCount = jest.fn(() => Promise.resolve(1));
  const queryRaw = jest.fn(() => {
    calls.push('lock');
    return Promise.resolve([]);
  });
  const updateMany = jest.fn(() => {
    calls.push('updateMany');
    return Promise.resolve({ count: 1 });
  });
  const invitationUpdateMany = jest.fn(() => Promise.resolve({ count: 0 }));
  const debtorCreate = jest.fn((args: { data: object }) =>
    Promise.resolve({ id: 'debtor-1', ...args.data }),
  );
  const auditLog = jest.fn(() => Promise.resolve());

  const tx = {
    $queryRaw: queryRaw,
    debtor: { create: debtorCreate, updateMany },
    invitation: { updateMany: invitationUpdateMany },
  };
  const prisma = {
    debtor: {
      findFirst: debtorFindFirst,
      findMany: debtorFindMany,
      count: debtorCount,
    },
    $transaction: jest.fn((fn: (client: typeof tx) => unknown) => fn(tx)),
  };

  return {
    calls,
    prisma,
    auditLog,
    debtorFindFirst,
    debtorFindMany,
    debtorCreate,
    updateMany,
  };
}

async function build(mocks: ReturnType<typeof setup>) {
  const moduleRef = await Test.createTestingModule({
    providers: [
      DebtorsService,
      { provide: PrismaService, useValue: mocks.prisma },
      { provide: AuditService, useValue: { log: mocks.auditLog } },
    ],
  }).compile();
  return moduleRef.get(DebtorsService);
}

describe('DebtorsService', () => {
  describe('duplicados al crear', () => {
    it('sin celular ni documento no busca duplicados', async () => {
      const mocks = setup();
      const service = await build(mocks);

      await service.create('business-1', 'user-1', { name: 'Ana' });

      expect(mocks.debtorFindFirst).not.toHaveBeenCalled();
      expect(mocks.debtorCreate).toHaveBeenCalled();
    });

    it('busca solo entre fichas activas y solo con los datos que vienen', async () => {
      const mocks = setup();
      mocks.debtorFindFirst.mockResolvedValue(null);
      const service = await build(mocks);

      await service.create('business-1', 'user-1', {
        name: 'Ana',
        phone: '3001112233',
      });

      const [[{ where }]] = mocks.debtorFindFirst.mock.calls as [
        [{ where: Prisma.DebtorWhereInput }],
      ];
      expect(where).toEqual({
        businessId: 'business-1',
        inactivatedAt: null,
        OR: [{ phone: '3001112233' }],
      });
    });

    it('marca el documento cuando ese es el que choca, aunque el celular también venga', async () => {
      const mocks = setup();
      mocks.debtorFindFirst.mockResolvedValue({
        id: 'debtor-9',
        phone: '3115550000',
        documentNumber: '1032876',
      });
      const service = await build(mocks);

      const error = (await service
        .create('business-1', 'user-1', {
          name: 'Ana',
          phone: '3001112233',
          documentNumber: '1032876',
        })
        .catch((e: unknown) => e)) as ConflictException;

      expect(error).toBeInstanceOf(ConflictException);
      expect(error.getResponse()).toMatchObject({
        error: 'DEBTOR_DUPLICATE',
        errors: { documentNumber: 'Ya tienes otro cliente con este documento' },
        debtorId: 'debtor-9',
      });
      expect(mocks.debtorCreate).not.toHaveBeenCalled();
    });
  });

  it('suma los saldos en Decimal: 0,1 + 0,2 da 0,3', async () => {
    const mocks = setup();
    mocks.debtorFindMany.mockResolvedValue([
      {
        id: 'debtor-1',
        debts: [
          { balance: new Prisma.Decimal('0.1') },
          { balance: new Prisma.Decimal('0.2') },
        ],
      },
    ]);
    const service = await build(mocks);

    const { data } = await service.findAll('business-1', {});

    expect(data[0]).toMatchObject({ totalBalance: 0.3, hasPendingDebt: true });
    expect(data[0]).not.toHaveProperty('debts');
  });

  describe('inactivate (quitar)', () => {
    const active = { id: 'debtor-1', userId: 'client-1', inactivatedAt: null };

    it('bloquea la ficha antes del UPDATE condicionado', async () => {
      const mocks = setup();
      mocks.debtorFindFirst.mockResolvedValue(active);
      const service = await build(mocks);

      await service.inactivate('debtor-1', 'business-1', 'user-1');

      expect(mocks.calls).toEqual(['lock', 'updateMany']);
      const [[{ data }]] = mocks.updateMany.mock.calls as unknown as [
        [{ data: Record<string, unknown> }],
      ];
      expect(data).toMatchObject({ userId: null });
    });

    it('si el UPDATE no encuentra la ficha sin saldo, responde 400 y no audita', async () => {
      const mocks = setup();
      mocks.debtorFindFirst.mockResolvedValue(active);
      mocks.updateMany.mockResolvedValueOnce({ count: 0 });
      const service = await build(mocks);

      await expect(
        service.inactivate('debtor-1', 'business-1', 'user-1'),
      ).rejects.toBeInstanceOf(BadRequestException);
      expect(mocks.auditLog).not.toHaveBeenCalled();
    });
  });

  describe('buildDebtorWhere (búsqueda)', () => {
    it('un número escrito con indicativo y espacios también se busca solo con dígitos', () => {
      const where = buildDebtorWhere({ businessId: 'b' }, ' +57 300 111 ');

      expect(where.OR).toEqual(
        expect.arrayContaining([
          { phone: { contains: '300111' } },
          { documentNumber: { contains: '300111' } },
        ]),
      );
    });

    it('un nombre no agrega la variante de dígitos', () => {
      const where = buildDebtorWhere({ businessId: 'b' }, 'Rosa');

      expect(JSON.stringify(where.OR)).not.toContain('"contains":""');
      expect(where.OR).toHaveLength(3);
    });

    it('hasDebt=false pide que ninguna deuda abierta tenga saldo', () => {
      const where = buildDebtorWhere({ businessId: 'b' }, undefined, false);

      expect(where.debts).toEqual({
        none: {
          status: { in: ['OPEN', 'PARTIAL'] },
          balance: { gt: 0 },
        },
      });
      expect(where.inactivatedAt).toBeNull();
    });
  });
});
