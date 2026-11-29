import {
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Post,
  Req,
  Res,
  UseGuards,
} from '@nestjs/common';
import { ApiOperation, ApiResponse, ApiTags } from '@nestjs/swagger';
import type { Request, Response } from 'express';
import type { RequestContext } from 'src/auth-log/auth-log.types';
import { LoginThrottlerGuard } from 'src/auth/guards/login-throttler.guard';
import { GetUser } from 'src/common/decorators/get-user.decorator';
import { ReqContext } from 'src/common/decorators/request-context.decorator';
import type { UserSafe } from 'src/users/user.select';
import {
  ADMIN_REFRESH_COOKIE,
  AdminAuthService,
  AdminSession,
} from './admin-auth.service';
import { AdminOriginGuard } from './admin-origin.guard';
import { AdminRoute } from './admin-route.decorator';
import {
  AdminLoginDto,
  AdminProfileDto,
  AdminSessionResponseDto,
} from './dto/admin-auth.dto';

@ApiTags('Admin · Sesión')
@Controller('admin/auth')
export class AdminAuthController {
  constructor(private readonly adminAuth: AdminAuthService) {}

  @Post('login')
  @HttpCode(HttpStatus.OK)
  @UseGuards(AdminOriginGuard, LoginThrottlerGuard)
  @ApiOperation({
    summary: 'Entrar al backoffice (solo ADMIN)',
    description:
      'Devuelve el access token y pone el refresh token en la cookie httpOnly appuntao_admin_rt. Cualquier rechazo responde el mismo 401.',
  })
  @ApiResponse({ status: 200, type: AdminSessionResponseDto })
  @ApiResponse({ status: 401, description: 'Credenciales inválidas' })
  @ApiResponse({ status: 403, description: 'Origen no permitido' })
  @ApiResponse({ status: 429, description: 'Demasiados intentos' })
  async login(
    @Body() dto: AdminLoginDto,
    @ReqContext() context: RequestContext,
    @Res({ passthrough: true }) res: Response,
  ): Promise<AdminSessionResponseDto> {
    return this.withCookie(res, await this.adminAuth.login(dto, context));
  }

  @Post('refresh')
  @HttpCode(HttpStatus.OK)
  @UseGuards(AdminOriginGuard)
  @ApiOperation({
    summary: 'Renovar el access token del backoffice con la cookie',
    description:
      'Rota el refresh token de la cookie. La sesión no se extiende: vence a las ADMIN_REFRESH_TOKEN_HOURS del login.',
  })
  @ApiResponse({ status: 200, type: AdminSessionResponseDto })
  @ApiResponse({ status: 401, description: 'Sin sesión o sesión vencida' })
  async refresh(
    @Req() req: Request,
    @ReqContext() context: RequestContext,
    @Res({ passthrough: true }) res: Response,
  ): Promise<AdminSessionResponseDto> {
    try {
      return this.withCookie(
        res,
        await this.adminAuth.refresh(this.cookieOf(req), context),
      );
    } catch (error) {
      // Una cookie que ya no sirve se borra, para que el navegador no la
      // siga enviando.
      res.clearCookie(ADMIN_REFRESH_COOKIE, this.adminAuth.cookieOptions());
      throw error;
    }
  }

  @Post('logout')
  @HttpCode(HttpStatus.OK)
  @UseGuards(AdminOriginGuard)
  @ApiOperation({ summary: 'Cerrar la sesión del backoffice' })
  @ApiResponse({ status: 200, description: 'Sesión cerrada' })
  async logout(
    @Req() req: Request,
    @ReqContext() context: RequestContext,
    @Res({ passthrough: true }) res: Response,
  ) {
    const result = await this.adminAuth.logout(this.cookieOf(req), context);
    res.clearCookie(ADMIN_REFRESH_COOKIE, this.adminAuth.cookieOptions());
    return result;
  }

  @Get('me')
  @AdminRoute()
  @ApiOperation({ summary: 'La cuenta del backoffice y sus permisos' })
  @ApiResponse({ status: 200, type: AdminProfileDto })
  me(@GetUser() user: UserSafe): AdminProfileDto {
    return this.adminAuth.profile(user);
  }

  private cookieOf(req: Request): string | undefined {
    const cookies = req.cookies as Record<string, unknown> | undefined;
    const value = cookies?.[ADMIN_REFRESH_COOKIE];
    return typeof value === 'string' && value ? value : undefined;
  }

  private withCookie(
    res: Response,
    { refreshToken, ...session }: AdminSession,
  ): AdminSessionResponseDto {
    res.cookie(ADMIN_REFRESH_COOKIE, refreshToken, {
      ...this.adminAuth.cookieOptions(),
      expires: new Date(session.sessionExpiresAt),
    });
    return session;
  }
}
