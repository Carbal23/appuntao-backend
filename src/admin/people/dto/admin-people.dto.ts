import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { AuthLogEvent } from '@prisma/client';
import { Type } from 'class-transformer';
import {
  IsEnum,
  IsInt,
  IsOptional,
  IsString,
  Length,
  Max,
  Min,
} from 'class-validator';

export class PeopleSearchQueryDto {
  @ApiProperty({
    description:
      'Correo, celular, documento o id. Se normaliza como en el login y se busca la coincidencia exacta',
    example: '300 123 4567',
  })
  @IsString()
  @Length(3, 254, { message: 'Escribe entre 3 y 254 caracteres' })
  q!: string;
}

export class AdminPageQueryDto {
  @ApiPropertyOptional({ default: 1 })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  page: number = 1;

  @ApiPropertyOptional({ default: 20, maximum: 100 })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(100)
  limit: number = 20;
}

export class AuthEventsQueryDto extends AdminPageQueryDto {
  @ApiPropertyOptional({ enum: AuthLogEvent })
  @IsOptional()
  @IsEnum(AuthLogEvent)
  event?: AuthLogEvent;
}

/** Estado de la cuenta, como lo muestra el backoffice. */
export type PersonStateCode =
  | 'ACTIVE'
  | 'DEACTIVATED'
  | 'DISABLED'
  | 'DELETION_PENDING'
  | 'ANONYMIZED';

export type SearchMatch = 'ID' | 'EMAIL' | 'PHONE' | 'DOCUMENT';
