import { Module } from '@nestjs/common';
import { AccountLifecycleModule } from 'src/account-lifecycle/account-lifecycle.module';
import { AuthLogModule } from 'src/auth-log/auth-log.module';
import { EmailVerificationModule } from 'src/email-verification/email-verification.module';
import { PrismaModule } from 'src/prisma/prisma.module';
import { AdminAuthController } from './auth/admin-auth.controller';
import { AdminAuthService } from './auth/admin-auth.service';
import { AdminJwtStrategy } from './auth/admin-jwt.strategy';
import { AdminOriginGuard } from './auth/admin-origin.guard';
import { AdminAuditService } from './audit/admin-audit.service';
import { AdminPeopleController } from './people/admin-people.controller';
import { AdminPeopleService } from './people/admin-people.service';
import { AdminPeopleActionsService } from './people/admin-people-actions.service';
import { UsersModule } from 'src/users/users.module';
import { EmailProvider } from 'src/providers/email.provider';
import { AdminDataRequestsController } from './data-requests/admin-data-requests.controller';
import { AdminDataRequestsService } from './data-requests/admin-data-requests.service';
import { AccountDeletionController } from './public/account-deletion.controller';
import { AccountDeletionService } from './public/account-deletion.service';
import { AdminLegalController } from './legal/admin-legal.controller';
import { AdminLegalService } from './legal/admin-legal.service';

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
    UsersModule,
  ],
  providers: [
    AdminAuthService,
    AdminJwtStrategy,
    AdminOriginGuard,
    AdminAuditService,
    AdminPeopleService,
    AdminPeopleActionsService,
    AdminDataRequestsService,
    AccountDeletionService,
    AdminLegalService,
    EmailProvider,
  ],
  controllers: [
    AdminAuthController,
    AdminPeopleController,
    AdminDataRequestsController,
    AdminLegalController,
    AccountDeletionController,
  ],
})
export class AdminModule {}
