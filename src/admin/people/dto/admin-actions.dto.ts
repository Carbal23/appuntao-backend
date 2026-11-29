import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { DocumentType } from '@prisma/client';
import { Transform } from 'class-transformer';
import {
  IsBoolean,
  IsEnum,
  IsOptional,
  IsString,
  IsUUID,
  Length,
  MaxLength,
} from 'class-validator';
import {
  IsColombianPhone,
  IsNormalizedEmail,
} from 'src/common/validation/contact.validators';

const trim = ({ value }: { value: unknown }) =>
  typeof value === 'string' ? value.trim() : value;

/** Toda acción del backoffice que cambia algo exige un motivo. */
export class AdminReasonOnlyDto {
  @ApiProperty({
    example: 'La persona escribió a soporte desde su correo pidiendo X',
    description: 'Por qué se hace. Queda en AdminAuditLog',
  })
  @Transform(trim)
  @IsString()
  @Length(10, 500, {
    message: 'El motivo debe tener entre 10 y 500 caracteres',
  })
  reason!: string;
}

export class AdminReasonDto extends AdminReasonOnlyDto {
  @ApiPropertyOptional({
    description: 'La solicitud de datos que respalda la acción, si la hay',
  })
  @IsOptional()
  @IsUUID('4')
  dataRequestId?: string;
}

export class AdminContactUpdateDto extends AdminReasonDto {
  @ApiPropertyOptional({ example: 'ana@correo.com' })
  @IsOptional()
  @IsNormalizedEmail()
  email?: string;

  @ApiPropertyOptional({ example: '3001234567' })
  @IsOptional()
  @IsColombianPhone()
  phone?: string;

  @ApiPropertyOptional({ enum: DocumentType })
  @IsOptional()
  @IsEnum(DocumentType)
  documentType?: DocumentType;

  @ApiPropertyOptional({ example: '1032876361' })
  @IsOptional()
  @Transform(trim)
  @IsString()
  @MaxLength(20)
  documentNumber?: string;
}

export class AdminScheduleDeletionDto extends AdminReasonOnlyDto {
  @ApiProperty({
    description:
      'Obligatoria: la solicitud de eliminación (DELETION) verificada de esta persona',
  })
  @IsUUID('4')
  dataRequestId!: string;

  @ApiPropertyOptional({
    description:
      'Si es dueña de negocios activos: el ADMIN confirmó con ella que se cerrarán',
  })
  @IsOptional()
  @IsBoolean()
  acknowledgeBusinessClosure?: boolean;
}
