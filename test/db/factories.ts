import {
  BusinessUserRole,
  DebtStatus,
  InvitationStatus,
  InvitationType,
  LegalAudience,
  Prisma,
} from '@prisma/client';
import * as bcrypt from 'bcrypt';
import { PrismaService } from 'src/prisma/prisma.service';

/**
 * Datos mínimos para las pruebas con base real, escritos directo con Prisma.
 * Cada función crea una sola cosa y devuelve la fila.
 */

let sequence = 0;
const next = () => ++sequence;

/**
 * Usuario con correo verificado. Con `password`, se guarda su hash bcrypt (el
 * mismo costo que el registro) para poder iniciar sesión.
 */
export async function createUser(
  prisma: PrismaService,
  name = 'Usuario',
  {
    password,
    ...extra
  }: Partial<Prisma.UserUncheckedCreateInput> & { password?: string } = {},
) {
  const n = next();
  return prisma.user.create({
    data: {
      email: `user${n}@test.appuntao`,
      firstName: name,
      lastName: `Prueba ${n}`,
      documentType: 'CC',
      documentNumber: `900${String(n).padStart(7, '0')}`,
      emailVerifiedAt: new Date(),
      password: password ? await bcrypt.hash(password, 10) : undefined,
      ...extra,
    },
  });
}

/** Negocio con su dueño ya registrado como miembro `OWNER`. */
export async function createBusiness(
  prisma: PrismaService,
  ownerId: string,
  name = 'Tienda de prueba',
) {
  const business = await prisma.business.create({
    data: { ownerId, name },
  });
  await addMember(prisma, business.id, ownerId, BusinessUserRole.OWNER);
  return business;
}

export function addMember(
  prisma: PrismaService,
  businessId: string,
  userId: string,
  role: BusinessUserRole,
) {
  return prisma.businessUser.create({ data: { businessId, userId, role } });
}

export function createDebtor(
  prisma: PrismaService,
  businessId: string,
  name = 'Cliente',
  extra: Omit<Prisma.DebtorUncheckedCreateInput, 'businessId' | 'name'> = {},
) {
  return prisma.debtor.create({ data: { businessId, name, ...extra } });
}

/**
 * Un tipo de documento legal con su versión publicada. `resetDatabase` borra
 * los tipos que siembra la migración, así que cada prueba que los necesite los
 * crea. Sin `version`, el tipo queda sin ningún documento publicado.
 */
export async function createLegalDocument(
  prisma: PrismaService,
  data: {
    code: string;
    audience?: LegalAudience;
    required?: boolean;
    version?: string | null;
    publishedAt?: Date;
  },
) {
  await prisma.legalDocumentKind.upsert({
    where: { code: data.code },
    create: {
      code: data.code,
      title: `Documento ${data.code}`,
      audience: data.audience ?? LegalAudience.ALL_USERS,
      required: data.required ?? true,
    },
    update: {},
  });
  if (data.version === null) return null;
  return prisma.legalDocument.create({
    data: {
      type: data.code,
      version: data.version ?? '1.0',
      content: `Texto de ${data.code}`,
      contentHash: `hash-${next()}`,
      publishedAt: data.publishedAt ?? new Date(Date.now() - 60_000),
    },
  });
}

/** Invitación de cliente para una ficha, pendiente salvo que se diga otra cosa. */
export function createDebtorInvitation(
  prisma: PrismaService,
  data: {
    businessId: string;
    debtorId: string;
    createdById: string;
    status?: InvitationStatus;
  },
) {
  return prisma.invitation.create({
    data: {
      businessId: data.businessId,
      debtorId: data.debtorId,
      createdById: data.createdById,
      type: InvitationType.DEBTOR,
      status: data.status ?? InvitationStatus.PENDING,
      code: `code-${next()}`,
      expiresAt: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000),
    },
  });
}

/**
 * Deuda sin movimientos: saldo igual al monto. `createdAt` decide el orden
 * del pago global (de la más antigua a la más nueva).
 */
export function createDebt(
  prisma: PrismaService,
  data: {
    businessId: string;
    debtorId: string;
    createdBy: string;
    amount: number | string;
    createdAt?: Date;
    status?: DebtStatus;
    dueDate?: Date | null;
    description?: string | null;
  },
) {
  const amount = new Prisma.Decimal(data.amount);
  return prisma.debt.create({
    data: {
      businessId: data.businessId,
      debtorId: data.debtorId,
      createdBy: data.createdBy,
      amount,
      balance: amount,
      status: data.status ?? DebtStatus.OPEN,
      createdAt: data.createdAt,
      dueDate: data.dueDate ?? null,
      description: data.description ?? null,
    },
  });
}

/** Saldo y estado actuales de una deuda, con el saldo como texto ("40.00"). */
export async function debtState(prisma: PrismaService, debtId: string) {
  const debt = await prisma.debt.findUniqueOrThrow({
    where: { id: debtId },
    select: { balance: true, status: true },
  });
  return { balance: debt.balance.toFixed(2), status: debt.status };
}
