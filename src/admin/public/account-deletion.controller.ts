import {
  Body,
  Controller,
  HttpCode,
  HttpStatus,
  Post,
  UseGuards,
} from '@nestjs/common';
import { ApiOperation, ApiResponse, ApiTags } from '@nestjs/swagger';
import type { RequestContext } from 'src/auth-log/auth-log.types';
import {
  CodeAttemptLimit,
  CodeRequestLimit,
  EmailCodeThrottlerGuard,
} from 'src/auth/guards/email-code-throttler.guard';
import { ReqContext } from 'src/common/decorators/request-context.decorator';
import { AccountDeletionService } from './account-deletion.service';
import {
  AccountDeletionConfirmDto,
  AccountDeletionRequestDto,
} from './dto/account-deletion.dto';

/** Rutas abiertas de la página pública de eliminación (sin sesión). */
@ApiTags('Público · Eliminar la cuenta')
@Controller('public/account-deletion')
export class AccountDeletionController {
  constructor(private readonly deletion: AccountDeletionService) {}

  @Post('request')
  @HttpCode(HttpStatus.OK)
  @UseGuards(EmailCodeThrottlerGuard)
  @CodeRequestLimit()
  @ApiOperation({
    summary: 'Pedir el código para eliminar la cuenta',
    description:
      'Si el correo es de una cuenta, le envía un código de 6 dígitos que vence en 15 minutos. Responde lo mismo exista o no.',
  })
  @ApiResponse({ status: 200, description: 'Solicitud recibida' })
  @ApiResponse({ status: 429, description: 'Demasiadas solicitudes' })
  requestDeletionCode(
    @Body() dto: AccountDeletionRequestDto,
    @ReqContext() context: RequestContext,
  ) {
    return this.deletion.request(dto, context);
  }

  @Post('confirm')
  @HttpCode(HttpStatus.OK)
  @UseGuards(EmailCodeThrottlerGuard)
  @CodeAttemptLimit()
  @ApiOperation({
    summary: 'Confirmar la eliminación con el código',
    description:
      'Programa la eliminación (result: SCHEDULED, 15 días para arrepentirse) o, si la cuenta la desactivó soporte, la deja para el equipo (result: RECEIVED).',
  })
  @ApiResponse({
    status: 400,
    description:
      'Código inválido o vencido, o falta confirmar el cierre de los negocios (BUSINESS_CLOSURE_ACK_REQUIRED)',
  })
  @ApiResponse({ status: 429, description: 'Demasiados intentos' })
  confirmDeletion(
    @Body() dto: AccountDeletionConfirmDto,
    @ReqContext() context: RequestContext,
  ) {
    return this.deletion.confirm(dto, context);
  }
}
