import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Transform } from 'class-transformer';
import {
  IsBoolean,
  IsDateString,
  IsOptional,
  IsString,
  IsUrl,
  Length,
  Matches,
} from 'class-validator';
import { AdminReasonOnlyDto } from 'src/admin/people/dto/admin-actions.dto';

const trim = ({ value }: { value: unknown }) =>
  typeof value === 'string' ? value.trim() : value;

/** Lo que se revisa antes de publicar. No guarda nada. */
export class CheckLegalDocumentDto {
  @ApiProperty({
    example: 'PRIVACY_POLICY',
    description: 'Un code del catálogo',
  })
  @IsString({ message: 'Elige el tipo de documento' })
  @Length(1, 60, { message: 'Elige el tipo de documento' })
  type!: string;

  @ApiProperty({
    example: '2026-12',
    description:
      'Nombre de la versión: letras, números, punto, guion o guion bajo. Único por tipo',
  })
  @Transform(trim)
  @Matches(/^[0-9A-Za-z][0-9A-Za-z._-]{0,39}$/, {
    message:
      'La versión debe tener de 1 a 40 caracteres: letras sin tildes, números, punto, guion o guion bajo (por ejemplo 2026-12)',
  })
  version!: string;

  @ApiProperty({
    description:
      'Texto completo en Markdown. Debe empezar con "# Título". Se normalizan los saltos de línea y los espacios del principio y el final',
  })
  @IsString({ message: 'Falta el texto del documento' })
  @Length(100, 300_000, {
    message: 'El texto debe tener entre 100 y 300.000 caracteres',
  })
  content!: string;

  @ApiPropertyOptional({
    example: '2026-12-15T00:00:00-05:00',
    description:
      'Desde cuándo rige. Sin fecha, desde que se publica. No puede ser en el pasado',
  })
  @IsOptional()
  @IsDateString({}, { message: 'La fecha de vigencia no es válida' })
  publishedAt?: string;
}

export class PublishLegalDocumentDto extends CheckLegalDocumentDto {
  @ApiProperty({
    example: 'Versión revisada por el abogado el 2026-12-01',
    description: 'Por qué se publica. Queda en AdminAuditLog',
  })
  @Transform(trim)
  @Length(10, 500, {
    message: 'El motivo debe tener entre 10 y 500 caracteres',
  })
  reason!: string;

  @ApiPropertyOptional({ description: 'Página pública donde también está' })
  @IsOptional()
  @IsUrl(
    { protocols: ['https'], require_protocol: true },
    { message: 'La URL debe empezar con https://' },
  )
  url?: string;

  @ApiPropertyOptional({
    description:
      'Obligatorio si la revisión dio avisos: confirma que se leyeron y se publica igual',
  })
  @IsOptional()
  @IsBoolean({ message: 'acknowledgeWarnings debe ser true o false' })
  acknowledgeWarnings?: boolean;
}

export class CancelLegalDocumentDto extends AdminReasonOnlyDto {}
