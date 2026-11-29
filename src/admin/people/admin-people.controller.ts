import {
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
  Query,
} from '@nestjs/common';
import { ApiOperation, ApiResponse, ApiTags } from '@nestjs/swagger';
import type { RequestContext } from 'src/auth-log/auth-log.types';
import { GetUser } from 'src/common/decorators/get-user.decorator';
import { ReqContext } from 'src/common/decorators/request-context.decorator';
import type { UserSafe } from 'src/users/user.select';
import { AdminPermission } from '../admin-permissions';
import { AdminRoute } from '../auth/admin-route.decorator';
import { AdminPeopleActionsService } from './admin-people-actions.service';
import { AdminPeopleService } from './admin-people.service';
import {
  AdminContactUpdateDto,
  AdminReasonDto,
  AdminReasonOnlyDto,
  AdminScheduleDeletionDto,
} from './dto/admin-actions.dto';
import {
  AdminPageQueryDto,
  AuthEventsQueryDto,
  PeopleSearchQueryDto,
} from './dto/admin-people.dto';

const personId = new ParseUUIDPipe({ version: '4' });

@ApiTags('Admin · Personas')
@Controller('admin/users')
export class AdminPeopleController {
  constructor(
    private readonly people: AdminPeopleService,
    private readonly actions: AdminPeopleActionsService,
  ) {}

  @Get('search')
  @AdminRoute(AdminPermission.PEOPLE_READ)
  @ApiOperation({
    summary: 'Buscar por correo, celular, documento o id',
    description:
      'Coincidencia exacta, hasta 10 resultados. Queda registrado en AdminAuditLog (USER_SEARCHED).',
  })
  search(
    @Query() query: PeopleSearchQueryDto,
    @GetUser() actor: UserSafe,
    @ReqContext() context: RequestContext,
  ) {
    return this.people.search(query.q, actor, context);
  }

  @Get(':id')
  @AdminRoute(AdminPermission.PEOPLE_READ)
  @ApiOperation({
    summary: 'Ficha de una persona',
    description:
      'Datos, estado, negocios, sesiones, aceptaciones legales y solicitudes. Queda registrado (USER_VIEWED).',
  })
  @ApiResponse({ status: 404, description: 'No existe esa persona' })
  detail(
    @Param('id', personId) id: string,
    @GetUser() actor: UserSafe,
    @ReqContext() context: RequestContext,
  ) {
    return this.people.detail(id, actor, context);
  }

  @Get(':id/auth-events')
  @AdminRoute(AdminPermission.PEOPLE_READ)
  @ApiOperation({
    summary: 'Eventos de seguridad (AuthLog) de una persona',
    description:
      'Paginados, del más reciente al más viejo. Pedir la primera página queda registrado (USER_AUTH_EVENTS_VIEWED).',
  })
  authEvents(
    @Param('id', personId) id: string,
    @Query() query: AuthEventsQueryDto,
    @GetUser() actor: UserSafe,
    @ReqContext() context: RequestContext,
  ) {
    return this.people.authEvents(id, query, actor, context);
  }

  @Get(':id/admin-log')
  @AdminRoute(AdminPermission.PEOPLE_READ)
  @ApiOperation({
    summary: 'Lo que los ADMIN hicieron o consultaron sobre una persona',
  })
  adminLog(
    @Param('id', personId) id: string,
    @Query() query: AdminPageQueryDto,
  ) {
    return this.people.adminLog(id, query);
  }

  // ---------------------------------------------------------- acciones
  // Todas exigen motivo, quedan en AdminAuditLog y responden 403 sobre una
  // cuenta ADMIN o la propia.

  @Patch(':id/contact')
  @AdminRoute(AdminPermission.PEOPLE_UPDATE)
  @ApiOperation({
    summary: 'Corregir correo, celular o documento',
    description:
      'Mismas reglas que el registro. Un correo nuevo queda sin verificar y se avisa al anterior y al nuevo. Responde lo que cambió.',
  })
  @ApiResponse({
    status: 400,
    description: 'Datos inválidos, repetidos o sin cambios',
  })
  updateContact(
    @Param('id', personId) id: string,
    @Body() dto: AdminContactUpdateDto,
    @GetUser() actor: UserSafe,
    @ReqContext() context: RequestContext,
  ) {
    return this.actions.updateContact(id, dto, actor, context);
  }

  @Post(':id/sessions/revoke')
  @HttpCode(HttpStatus.OK)
  @AdminRoute(AdminPermission.PEOPLE_SESSIONS)
  @ApiOperation({
    summary: 'Cerrar todas las sesiones de la app',
    description:
      'Borra sus refresh tokens y el access token en uso deja de servir en la siguiente petición.',
  })
  revokeSessions(
    @Param('id', personId) id: string,
    @Body() dto: AdminReasonOnlyDto,
    @GetUser() actor: UserSafe,
    @ReqContext() context: RequestContext,
  ) {
    return this.actions.revokeSessions(id, dto, actor, context);
  }

  @Post(':id/deactivate')
  @HttpCode(HttpStatus.OK)
  @AdminRoute(AdminPermission.PEOPLE_STATUS)
  @ApiOperation({
    summary: 'Desactivar la cuenta',
    description:
      'Cierra sus sesiones y detiene una eliminación pendiente. Solo un ADMIN la puede reactivar.',
  })
  deactivate(
    @Param('id', personId) id: string,
    @Body() dto: AdminReasonDto,
    @GetUser() actor: UserSafe,
    @ReqContext() context: RequestContext,
  ) {
    return this.actions.deactivate(id, dto, actor, context);
  }

  @Post(':id/reactivate')
  @HttpCode(HttpStatus.OK)
  @AdminRoute(AdminPermission.PEOPLE_STATUS)
  @ApiOperation({
    summary: 'Reactivar la cuenta',
    description:
      'No sirve si la persona pidió eliminarla: solo ella puede cancelarlo.',
  })
  reactivate(
    @Param('id', personId) id: string,
    @Body() dto: AdminReasonDto,
    @GetUser() actor: UserSafe,
    @ReqContext() context: RequestContext,
  ) {
    return this.actions.reactivate(id, dto, actor, context);
  }

  @Get(':id/deletion-preview')
  @AdminRoute(AdminPermission.PEOPLE_STATUS)
  @ApiOperation({
    summary: 'Qué pasará si se elimina la cuenta',
    description: 'Lo mismo que ve la persona en la app antes de eliminarla.',
  })
  deletionPreview(
    @Param('id', personId) id: string,
    @GetUser() actor: UserSafe,
  ) {
    return this.actions.deletionPreview(id, actor);
  }

  @Post(':id/deletion')
  @HttpCode(HttpStatus.OK)
  @AdminRoute(AdminPermission.PEOPLE_STATUS)
  @ApiOperation({
    summary: 'Programar la eliminación de la cuenta',
    description:
      'Exige una solicitud DELETION de esta persona, abierta y verificada, que queda resuelta. La persona puede cancelarla iniciando sesión dentro del plazo de gracia.',
  })
  @ApiResponse({
    status: 400,
    description:
      'Sin solicitud válida (DELETION_REQUEST_REQUIRED), falta confirmar el cierre de negocios (BUSINESS_CLOSURE_ACK_REQUIRED) o ya está programada',
  })
  scheduleDeletion(
    @Param('id', personId) id: string,
    @Body() dto: AdminScheduleDeletionDto,
    @GetUser() actor: UserSafe,
    @ReqContext() context: RequestContext,
  ) {
    return this.actions.scheduleDeletion(id, dto, actor, context);
  }
}
