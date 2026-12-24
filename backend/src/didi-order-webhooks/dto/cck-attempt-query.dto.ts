import { Type } from 'class-transformer';
import { IsIn, IsInt, IsOptional, IsString, Max, MaxLength, Min } from 'class-validator';

export class CckAttemptQueryDto {
  @IsOptional() @Type(() => Number) @IsInt() @Min(1) @Max(1000000)
  page = 1;

  @IsOptional() @Type(() => Number) @IsInt() @Min(1) @Max(100)
  limit = 25;

  @IsOptional() @IsString() @MaxLength(128)
  orderId?: string;

  @IsOptional() @IsString() @MaxLength(128)
  eventType?: string;

  @IsOptional() @IsIn(['sent', 'success', 'http_error', 'no_response'])
  result?: 'sent' | 'success' | 'http_error' | 'no_response';
}
