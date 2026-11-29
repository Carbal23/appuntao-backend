import { ApiProperty } from '@nestjs/swagger';
import { Transform } from 'class-transformer';
import { IsEmail, IsNotEmpty, IsString, MaxLength } from 'class-validator';
import { AdminPermission } from 'src/admin/admin-permissions';

export class AdminLoginDto {
  @ApiProperty({ example: 'soporte@appuntao.com' })
  @Transform(({ value }: { value: unknown }) =>
    typeof value === 'string' ? value.trim().toLowerCase() : value,
  )
  @IsEmail({}, { message: 'Escribe un correo válido' })
  @MaxLength(254)
  email!: string;

  @ApiProperty()
  @IsString()
  @IsNotEmpty()
  @MaxLength(200)
  password!: string;
}

export class AdminProfileDto {
  @ApiProperty() id!: string;
  @ApiProperty() firstName!: string;
  @ApiProperty() lastName!: string;
  @ApiProperty({ nullable: true }) email!: string | null;
  @ApiProperty({ example: 'ADMIN' }) role!: string;
  @ApiProperty({ enum: AdminPermission, isArray: true })
  permissions!: AdminPermission[];
}

export class AdminSessionResponseDto {
  @ApiProperty() accessToken!: string;
  @ApiProperty({ example: '15m' }) accessTokenExpiresIn!: string;
  @ApiProperty({
    example: '2026-11-29T06:00:00.000Z',
    description:
      'Cuándo vence la sesión. Renovar no la extiende: después hay que volver a entrar',
  })
  sessionExpiresAt!: string;
  @ApiProperty({ type: AdminProfileDto }) admin!: AdminProfileDto;
}
