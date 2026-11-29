import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { IsBoolean, IsOptional, Matches } from 'class-validator';
import { IsRequiredEmail } from 'src/common/validation/contact.validators';

export class AccountDeletionRequestDto {
  @ApiProperty({ example: 'ana@correo.com' })
  @IsRequiredEmail()
  email!: string;
}

export class AccountDeletionConfirmDto extends AccountDeletionRequestDto {
  @ApiProperty({ example: '123456' })
  @Matches(/^\d{6}$/, { message: 'El código tiene 6 dígitos' })
  code!: string;

  @ApiPropertyOptional({
    description:
      'Obligatorio si es dueña de negocios activos: entiende que se cerrarán',
  })
  @IsOptional()
  @IsBoolean()
  acknowledgeBusinessClosure?: boolean;
}
