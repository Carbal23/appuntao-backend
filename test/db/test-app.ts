import { INestApplication } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { Test } from '@nestjs/testing';
import { getStorageToken } from '@nestjs/throttler';
import request from 'supertest';
import { App } from 'supertest/types';
import { AppModule } from 'src/app.module';
import { configureApp } from 'src/app.setup';
import { PrismaService } from 'src/prisma/prisma.service';
import { EmailProvider } from 'src/providers/email.provider';

/** Un correo que la aplicación habría enviado: el método y sus argumentos. */
export type SentEmail = { method: string; args: unknown[] };

export type TestApp = {
  app: INestApplication<App>;
  prisma: PrismaService;
  /** Token de acceso válido para el usuario, como el que da el login. */
  tokenFor: (user: { id: string; role?: string }) => Promise<string>;
  /** Access token del backoffice (`aud: 'backoffice'`), como el de su login. */
  adminTokenFor: (user: { id: string; role?: string }) => Promise<string>;
  /**
   * Borra los conteos de los límites de intentos (`@Throttle`). Viven en
   * memoria y todas las pruebas llegan desde la misma IP: sin esto, los
   * intentos de una prueba cuentan en la siguiente.
   */
  resetLimits: () => void;
  /**
   * Los correos que se habrían enviado, en orden. Ninguno sale a Resend:
   * `EmailProvider` se reemplaza por uno que solo los anota.
   */
  emails: SentEmail[];
  close: () => Promise<void>;
};

/**
 * La aplicación completa (`AppModule`), con la configuración de `main.ts` y
 * conectada a la base de pruebas. Guards, DTOs, services y SQL son los
 * reales; solo se reemplaza el envío de correos (ver `emails`).
 */
export async function createTestApp(): Promise<TestApp> {
  // PrismaService anuncia la conexión con console.log.
  jest.spyOn(console, 'log').mockImplementation();

  const emails: SentEmail[] = [];
  // Cualquier `send…` responde como Resend cuando el envío sale bien.
  const fakeEmail = new Proxy(
    {},
    {
      get: (_target, method) =>
        typeof method === 'string' && method.startsWith('send')
          ? (...args: unknown[]) => {
              emails.push({ method, args });
              return Promise.resolve({ data: { id: 'test' }, error: null });
            }
          : undefined,
    },
  );

  const moduleRef = await Test.createTestingModule({
    imports: [AppModule],
  })
    .overrideProvider(EmailProvider)
    .useValue(fakeEmail)
    .compile();

  const app = moduleRef.createNestApplication<INestApplication<App>>({
    logger: false,
  });
  configureApp(app);
  await app.init();

  const prisma = app.get(PrismaService);
  const jwt = app.get(JwtService, { strict: false });
  // `hitExpirations` es privado; si se limpia solo `storage`, al vencer los
  // golpes viejos se descontarían de los conteos nuevos.
  const limits = app.get<
    unknown,
    {
      storage: Map<string, unknown>;
      hitExpirations?: Map<string, unknown>;
    }
  >(getStorageToken(), { strict: false });

  return {
    app,
    prisma,
    tokenFor: (user) =>
      jwt.signAsync({ sub: user.id, role: user.role ?? 'USER' }),
    adminTokenFor: (user) =>
      jwt.signAsync({
        sub: user.id,
        role: user.role ?? 'ADMIN',
        aud: 'backoffice',
      }),
    resetLimits: () => {
      limits.storage.clear();
      limits.hitExpirations?.clear();
    },
    emails,
    close: () => app.close(),
  };
}

/**
 * Vacía todas las tablas menos la de migraciones. Se llama antes de cada
 * prueba: cada una arma sus propios datos.
 */
export async function resetDatabase(prisma: PrismaService): Promise<void> {
  const tables = await prisma.$queryRaw<{ tablename: string }[]>`
    SELECT tablename FROM pg_tables
    WHERE schemaname = 'public' AND tablename <> '_prisma_migrations'`;
  if (!tables.length) return;
  const list = tables.map((t) => `"public"."${t.tablename}"`).join(', ');
  await prisma.$executeRawUnsafe(`TRUNCATE TABLE ${list} CASCADE`);
}

/** Petición autenticada dentro de un negocio (header `x-business-id`). */
export function asMember(
  app: INestApplication<App>,
  token: string,
  businessId: string,
) {
  const server = app.getHttpServer();
  const auth = (req: request.Test) =>
    req
      .set('Authorization', `Bearer ${token}`)
      .set('x-business-id', businessId);
  return {
    get: (url: string) => auth(request(server).get(url)),
    post: (url: string, body: object = {}) =>
      auth(request(server).post(url)).send(body),
    patch: (url: string, body: object = {}) =>
      auth(request(server).patch(url)).send(body),
    delete: (url: string) => auth(request(server).delete(url)),
  };
}
