import { Module } from '@nestjs/common';
import { AccountLifecycleModule } from 'src/account-lifecycle/account-lifecycle.module';
import { AuthLogModule } from 'src/auth-log/auth-log.module';
import { EmailVerificationModule } from 'src/email-verification/email-verification.module';
import { PrismaModule } from 'src/prisma/prisma.module';
import { AdminAuthController } from './auth/admin-auth.controller';
import { AdminAuthService } from './auth/admin-auth.service';
import { AdminJwtStrategy } from './auth/admin-jwt.strategy';
import { AdminOriginGuard } from './auth/admin-origin.guard';

/**
 * Backoffice: rutas `/api/admin/*` para el equipo de APPUNTAO. No escribe en
 * la base por su cuenta: usa los services de cada módulo. Ver
 * docs/backoffice/README.md.
 */
@Module({
  imports: [
    PrismaModule,
    AuthLogModule,
    AccountLifecycleModule,
    EmailVerificationModule,
  ],
  providers: [AdminAuthService, AdminJwtStrategy, AdminOriginGuard],
  controllers: [AdminAuthController],
})
export class AdminModule {}
