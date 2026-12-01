import {
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  ParseUUIDPipe,
  Post,
} from '@nestjs/common';
import { ApiOperation, ApiResponse, ApiTags } from '@nestjs/swagger';
import type { RequestContext } from 'src/auth-log/auth-log.types';
import { GetUser } from 'src/common/decorators/get-user.decorator';
import { ReqContext } from 'src/common/decorators/request-context.decorator';
import type { UserSafe } from 'src/users/user.select';
import { AdminPermission } from '../admin-permissions';
import { AdminRoute } from '../auth/admin-route.decorator';
import { AdminLegalService } from './admin-legal.service';
import {
  CancelLegalDocumentDto,
  CheckLegalDocumentDto,
  PublishLegalDocumentDto,
} from './dto/admin-legal.dto';

const documentId = new ParseUUIDPipe({ version: '4' });

@ApiTags('Admin · Documentos legales')
@Controller('admin/legal')
export class AdminLegalController {
  constructor(private readonly legal: AdminLegalService) {}

  @Get('kinds')
  @AdminRoute(AdminPermission.LEGAL_READ)
  @ApiOperation({
    summary: 'Catálogo de documentos',
    description:
      'Cada tipo con su versión vigente, las programadas y, si es obligatorio, cuántas personas ya aceptaron la vigente.',
  })
  kinds() {
    return this.legal.kinds();
  }

  @Get('kinds/:code')
  @AdminRoute(AdminPermission.LEGAL_READ)
  @ApiOperation({ summary: 'Un tipo con todas sus versiones (sin el texto)' })
  @ApiResponse({ status: 404, description: 'No existe ese tipo' })
  versions(@Param('code') code: string) {
    return this.legal.versions(code);
  }

  @Get('documents/:id')
  @AdminRoute(AdminPermission.LEGAL_READ)
  @ApiOperation({
    summary: 'Una versión con su texto',
    description: 'Incluye la versión vigente de su tipo, para comparar.',
  })
  @ApiResponse({ status: 404, description: 'No existe esa versión' })
  document(@Param('id', documentId) id: string) {
    return this.legal.document(id);
  }

  @Post('documents/check')
  @HttpCode(HttpStatus.OK)
  @AdminRoute(AdminPermission.LEGAL_PUBLISH)
  @ApiOperation({
    summary: 'Revisar un texto antes de publicarlo (no guarda nada)',
    description:
      'Responde con los mismos errores que publicar. Si pasa, devuelve el texto normalizado, su huella, los avisos de formato y a cuántas personas les quedará pendiente.',
  })
  @ApiResponse({
    status: 409,
    description: 'La versión ya existe, o el texto es igual a otra versión',
  })
  check(@Body() dto: CheckLegalDocumentDto) {
    return this.legal.check(dto);
  }

  @Post('documents')
  @AdminRoute(AdminPermission.LEGAL_PUBLISH)
  @ApiOperation({
    summary: 'Publicar una versión',
    description:
      'Rige desde publishedAt (por defecto, ahora). Si el tipo es obligatorio, queda pendiente para todos los que tenían la anterior. Si la revisión dio avisos, exige acknowledgeWarnings.',
  })
  @ApiResponse({
    status: 400,
    description:
      'Datos inválidos o avisos sin confirmar (LEGAL_WARNINGS_NOT_ACKNOWLEDGED)',
  })
  @ApiResponse({
    status: 409,
    description: 'La versión ya existe, o el texto es igual a otra versión',
  })
  publish(
    @Body() dto: PublishLegalDocumentDto,
    @GetUser() actor: UserSafe,
    @ReqContext() context: RequestContext,
  ) {
    return this.legal.publish(dto, actor, context);
  }

  @Post('documents/:id/cancel')
  @HttpCode(HttpStatus.OK)
  @AdminRoute(AdminPermission.LEGAL_PUBLISH)
  @ApiOperation({
    summary: 'Cancelar una versión programada que todavía no rige',
  })
  @ApiResponse({ status: 409, description: 'Ya rige o ya rigió' })
  cancel(
    @Param('id', documentId) id: string,
    @Body() dto: CancelLegalDocumentDto,
    @GetUser() actor: UserSafe,
    @ReqContext() context: RequestContext,
  ) {
    return this.legal.cancel(id, dto, actor, context);
  }
}
