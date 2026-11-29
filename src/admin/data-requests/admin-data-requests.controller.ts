import {
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  ParseUUIDPipe,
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
import { AdminDataRequestsService } from './admin-data-requests.service';
import {
  CreateDataRequestDto,
  DataRequestListQueryDto,
  DataRequestResolutionDto,
} from './dto/data-requests.dto';

const requestId = new ParseUUIDPipe({ version: '4' });

@ApiTags('Admin · Solicitudes de datos')
@Controller('admin/data-requests')
export class AdminDataRequestsController {
  constructor(private readonly requests: AdminDataRequestsService) {}

  @Get()
  @AdminRoute(AdminPermission.DATA_REQUESTS_READ)
  @ApiOperation({
    summary: 'Solicitudes de datos, ordenadas por plazo',
    description:
      'Sin filtro de estado no muestra las PENDING_VERIFICATION (intentos web sin confirmar).',
  })
  list(@Query() query: DataRequestListQueryDto, @GetUser() actor: UserSafe) {
    return this.requests.list(query, actor);
  }

  @Get(':id')
  @AdminRoute(AdminPermission.DATA_REQUESTS_READ)
  @ApiOperation({
    summary: 'Detalle de una solicitud, con su historial',
    description: 'Queda registrado (DATA_REQUEST_VIEWED).',
  })
  @ApiResponse({ status: 404, description: 'No existe esa solicitud' })
  detail(
    @Param('id', requestId) id: string,
    @GetUser() actor: UserSafe,
    @ReqContext() context: RequestContext,
  ) {
    return this.requests.detail(id, actor, context);
  }

  @Post()
  @AdminRoute(AdminPermission.DATA_REQUESTS_MANAGE)
  @ApiOperation({
    summary:
      'Registrar una solicitud que llegó por correo, teléfono u otro canal',
    description:
      'Queda OPEN, con la identidad verificada y su plazo legal calculado.',
  })
  create(
    @Body() dto: CreateDataRequestDto,
    @GetUser() actor: UserSafe,
    @ReqContext() context: RequestContext,
  ) {
    return this.requests.create(dto, actor, context);
  }

  @Post(':id/assign')
  @HttpCode(HttpStatus.OK)
  @AdminRoute(AdminPermission.DATA_REQUESTS_MANAGE)
  @ApiOperation({ summary: 'Tomar la solicitud (queda IN_PROGRESS)' })
  assign(
    @Param('id', requestId) id: string,
    @GetUser() actor: UserSafe,
    @ReqContext() context: RequestContext,
  ) {
    return this.requests.assign(id, actor, context);
  }

  @Post(':id/resolve')
  @HttpCode(HttpStatus.OK)
  @AdminRoute(AdminPermission.DATA_REQUESTS_MANAGE)
  @ApiOperation({ summary: 'Cerrar la solicitud como resuelta' })
  resolve(
    @Param('id', requestId) id: string,
    @Body() dto: DataRequestResolutionDto,
    @GetUser() actor: UserSafe,
    @ReqContext() context: RequestContext,
  ) {
    return this.requests.resolve(id, dto, actor, context);
  }

  @Post(':id/reject')
  @HttpCode(HttpStatus.OK)
  @AdminRoute(AdminPermission.DATA_REQUESTS_MANAGE)
  @ApiOperation({ summary: 'Cerrar la solicitud como rechazada' })
  reject(
    @Param('id', requestId) id: string,
    @Body() dto: DataRequestResolutionDto,
    @GetUser() actor: UserSafe,
    @ReqContext() context: RequestContext,
  ) {
    return this.requests.reject(id, dto, actor, context);
  }
}
