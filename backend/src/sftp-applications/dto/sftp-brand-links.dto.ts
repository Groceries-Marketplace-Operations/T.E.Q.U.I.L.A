import { ArrayUnique, IsArray, IsBoolean, IsIn, IsObject, IsOptional, IsUUID, ValidateIf } from 'class-validator';

export class SftpBrandLinksDto {
  @ValidateIf((_object, value) => value !== undefined)
  @IsIn(['catalog', 'promotions'])
  purpose?: 'catalog' | 'promotions';

  @ValidateIf((_object, value) => value !== undefined)
  @IsBoolean()
  stockControlEnabled?: boolean;

  // Cross-field checks, including column collisions, are shared with the stock reader.
  @ValidateIf((_object, value) => value !== undefined)
  @IsObject()
  stockLayout?: Record<string, unknown>;

  // UUIDs from the brand catalog, not the commercial DiDi identifiers.
  @ValidateIf((_object, value) => value !== undefined)
  @IsArray()
  @ArrayUnique((id: unknown) => typeof id === 'string' ? id.toLowerCase() : id)
  @IsUUID('all', { each: true })
  brandIds?: string[];

  // Previous clients can still manage an account with at most one brand.
  @IsOptional()
  @IsUUID()
  brandId?: string | null;
}
