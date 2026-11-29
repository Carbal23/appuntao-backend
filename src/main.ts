import { NestFactory } from '@nestjs/core';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { AppModule } from './app.module';
import { Logger } from '@nestjs/common';
import { DocumentBuilder, SwaggerModule } from '@nestjs/swagger';
import { SWAGGER_AUTH } from './common/swagger/swagger.constans';
import { configureApp } from './app.setup';
import { parseCorsOrigins } from './config/admin.config';

async function bootstrap() {
  const app = await NestFactory.create<NestExpressApplication>(AppModule);

  // Detrás de un proxy (Render, nginx…), la IP de la conexión es la del
  // proxy. TRUST_PROXY indica cuántos saltos de proxy creer para tomar la IP
  // real del cliente de X-Forwarded-For; sin ella, los límites de intentos y
  // los registros de seguridad verían a todos los usuarios con la misma IP.
  const trustProxy = Number(process.env.TRUST_PROXY);
  if (trustProxy > 0) app.set('trust proxy', trustProxy);
  configureApp(app);

  const config = new DocumentBuilder()
    .setTitle('APPUNTAO API')
    .setDescription(
      'APPUNTAO API para gestión de negocios, deudas, pagos y usuarios',
    )
    .setVersion('1.0.0')
    .addBearerAuth(SWAGGER_AUTH, 'access-token')
    .addBearerAuth(
      { ...SWAGGER_AUTH, description: 'Access token del backoffice' },
      'admin-access-token',
    )
    .build();

  const document = SwaggerModule.createDocument(app, config);

  if (process.env.NODE_ENV !== 'production') {
    SwaggerModule.setup('docs', app, document);
  }

  // Content-Disposition se expone para que el frontend web pueda leer el
  // nombre de los archivos que descarga (por ejemplo, el Excel del negocio).
  // Con CORS_ORIGINS, solo esos orígenes web reciben respuestas, y con
  // cookies (la sesión del backoffice). La app nativa no envía Origin y no
  // la afecta. Sin la variable, CORS queda abierto y sin cookies.
  const corsOrigins = parseCorsOrigins(process.env.CORS_ORIGINS);
  app.enableCors(
    corsOrigins.length
      ? {
          origin: corsOrigins,
          credentials: true,
          exposedHeaders: ['Content-Disposition'],
        }
      : { exposedHeaders: ['Content-Disposition'] },
  );
  await app.listen(process.env.PORT ?? 3000, '0.0.0.0');
}

bootstrap().catch((error: unknown) => {
  new Logger('Bootstrap').error(
    'No se pudo iniciar la aplicación',
    error instanceof Error ? error.stack : String(error),
  );
  process.exit(1);
});
