import { Type } from 'class-transformer';
import { IsIn, IsInt, IsOptional, IsString, IsUUID, Max, MaxLength, Min } from 'class-validator';

export class ListAutoOpenResultsDto {
  @IsOptional() @Type(() => Number) @IsInt() @Min(1) @Max(100000)
  page = 1;

  @IsOptional() @IsString() @MaxLength(120)
  search?: string;

  @IsOptional() @IsUUID()
  brandRunId?: string;

  @IsOptional()
  @IsIn(['pending', 'opened', 'issues', 'failed', 'closed', 'request_failed', 'unverified', 'skipped', 'emergency', 'cr', 'configuration', 'simulation'])
  outcome?: string;
}
