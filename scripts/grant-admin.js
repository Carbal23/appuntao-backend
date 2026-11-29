/**
 * Da o quita el rol ADMIN (acceso al backoffice) a una cuenta, en la base del
 * entorno elegido. Es la única forma de hacerlo: el backoffice no cambia roles.
 *
 * Uso:
 *   npm run admin:grant:local -- --email soporte@appuntao.com
 *   npm run admin:grant:local -- --email soporte@appuntao.com --revoke
 *   npm run admin:grant:local -- --list        (cuentas ADMIN actuales)
 *
 * Queda en AdminAuditLog (ADMIN_ROLE_GRANTED / ADMIN_ROLE_REVOKED) con
 * adminId vacío y meta.by = "script". Quitar el rol cierra también las
 * sesiones del backoffice de esa cuenta. Ver docs/backoffice/etapa-1.md.
 */
const { PrismaClient } = require('@prisma/client');

function parseArgs(argv) {
  const args = {};
  for (let i = 0; i < argv.length; i += 1) {
    if (!argv[i].startsWith('--')) throw new Error(`Argumento inválido: ${argv[i]}`);
    const key = argv[i].slice(2);
    if (key === 'list' || key === 'revoke') {
      args[key] = true;
    } else {
      args[key] = argv[i + 1];
      i += 1;
    }
  }
  return args;
}

async function list(prisma) {
  const admins = await prisma.user.findMany({
    where: { role: 'ADMIN' },
    select: { email: true, firstName: true, lastName: true, inactivatedAt: true },
    orderBy: { createdAt: 'asc' },
  });
  if (!admins.length) {
    console.log('No hay cuentas ADMIN.');
    return;
  }
  for (const admin of admins) {
    const state = admin.inactivatedAt ? ' (desactivada)' : '';
    console.log(`  ${(admin.email ?? '(sin correo)').padEnd(36)} ${admin.firstName} ${admin.lastName}${state}`);
  }
}

async function setRole(prisma, email, revoke) {
  const user = await prisma.user.findFirst({
    where: { email: email.trim().toLowerCase(), anonymizedAt: null },
  });
  if (!user) throw new Error(`No hay una cuenta activa con el correo ${email}`);

  const role = revoke ? 'USER' : 'ADMIN';
  if (user.role === role) {
    console.log(`La cuenta ${user.email} ya tiene el rol ${role}. No se cambió nada.`);
    return;
  }
  if (!revoke && user.inactivatedAt) {
    throw new Error('La cuenta está desactivada: reactívala antes de darle el rol ADMIN');
  }

  await prisma.$transaction([
    prisma.user.update({ where: { id: user.id }, data: { role } }),
    // Sin el rol, sus sesiones del backoffice ya no sirven: se borran.
    ...(revoke
      ? [prisma.refreshToken.deleteMany({ where: { userId: user.id, audience: 'BACKOFFICE' } })]
      : []),
    prisma.adminAuditLog.create({
      data: {
        adminId: null,
        action: revoke ? 'ADMIN_ROLE_REVOKED' : 'ADMIN_ROLE_GRANTED',
        targetUserId: user.id,
        meta: { by: 'script', from: user.role, to: role },
      },
    }),
  ]);

  console.log(
    revoke
      ? `Se quitó el rol ADMIN a ${user.email}.`
      : `${user.email} ahora es ADMIN y puede entrar al backoffice.`,
  );
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const prisma = new PrismaClient();
  try {
    if (args.list) {
      await list(prisma);
      return;
    }
    if (!args.email) {
      throw new Error('Falta --email. Usa --list para ver las cuentas ADMIN.');
    }
    await setRole(prisma, args.email, Boolean(args.revoke));
  } finally {
    await prisma.$disconnect();
  }
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
});
