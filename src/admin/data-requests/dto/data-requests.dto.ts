import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import {
  DataRequestChannel,
  DataRequestStatus,
  DataRequestType,
} from '@prisma/client';
import { Transform } from 'class-transformer';
import {
  IsBoolean,
  IsEnum,
  IsIn,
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
import { AdminPageQueryDto } from 'src/admin/people/dto/admin-people.dto';

const trim = ({ value }: { value: unknown }) =>
  typeof value === 'string' ? value.trim() : value;

/** Las que registra un ADMIN: las web llegan solas por la página pública. */
const MANUAL_CHANNELS = [
  DataRequestChannel.EMAIL,
  DataRequestChannel.PHONE,
  DataRequestChannel.OTHER,
];

export class DataRequestListQueryDto extends AdminPageQueryDto {
  @ApiPropertyOptional({
    enum: DataRequestStatus,
    description:
      'Sin estado, lista todas menos las PENDING_VERIFICATION (intentos web sin confirmar)',
  })
  @IsOptional()
  @IsEnum(DataRequestStatus)
  status?: DataRequestStatus;

  @ApiPropertyOptional({ enum: DataRequestType })
  @IsOptional()
  @IsEnum(DataRequestType)
  type?: DataRequestType;

  @ApiPropertyOptional({ description: 'Solo las asignadas a quien consulta' })
  @IsOptional()
  @Transform(
    ({ value }: { value: unknown }) => value === 'true' || value === true,
  )
  @IsBoolean()
  assignedToMe?: boolean;
}

export class CreateDataRequestDto {
  @ApiProperty({ enum: DataRequestType })
  @IsEnum(DataRequestType)
  type!: DataRequestType;

  @ApiProperty({ enum: MANUAL_CHANNELS })
  @IsIn(MANUAL_CHANNELS, {
    message: 'El canal debe ser EMAIL, PHONE u OTHER',
  })
  channel!: DataRequestChannel;

  @ApiPropertyOptional({ description: 'La cuenta, si se identificó' })
  @IsOptional()
  @IsUUID('4')
  userId?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsNormalizedEmail()
  contactEmail?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsColombianPhone()
  contactPhone?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @Transform(trim)
  @IsString({ message: 'El nombre debe ser texto' })
  @MaxLength(120, { message: 'El nombre es muy largo' })
  requesterName?: string;

  @ApiProperty({ description: 'Qué pide la persona' })
  @Transform(trim)
  @Length(10, 2000, {
    message: 'La descripción debe tener entre 10 y 2000 caracteres',
  })
  description!: string;

  @ApiProperty({
    description:
      'Cómo se comprobó que quien pide es el titular (por ejemplo: "Escribió desde el correo de la cuenta")',
  })
  @Transform(trim)
  @Length(10, 500, {
    message: 'Explica en 10 a 500 caracteres cómo se verificó la identidad',
  })
  identityVerification!: string;
}

export class DataRequestResolutionDto {
  @ApiProperty({ description: 'Qué se hizo o por qué se rechaza' })
  @Transform(trim)
  @Length(10, 2000, {
    message: 'La respuesta debe tener entre 10 y 2000 caracteres',
  })
  resolution!: string;
}
