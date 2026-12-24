import { Controller, Get, Header, Param, ParseUUIDPipe, Query, UseGuards } from '@nestjs/common';
import { AccountRole } from '@prisma/client';
import { Roles } from '../auth/decorators/roles.decorator';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { RolesGuard } from '../auth/guards/roles.guard';
import { CckAttemptService } from './cck-attempt.service';
import { CckAttemptQueryDto } from './dto/cck-attempt-query.dto';

// Keep raw forwarding messages out of the ordinary application-editing permission.
@Controller('order-webhook/events/cck-attempts')
@UseGuards(JwtAuthGuard, RolesGuard)
@Roles(AccountRole.super_admin)
export class CckAttemptController {
  constructor(private readonly attempts: CckAttemptService) {}

  @Get()
  @Header('Cache-Control', 'private, no-store')
  list(@Query() query: CckAttemptQueryDto) {
    return this.attempts.list(query);
  }

  @Get(':attemptId')
  @Header('Cache-Control', 'private, no-store')
  detail(@Param('attemptId', new ParseUUIDPipe({ version: '4' })) id: string) {
    return this.attempts.detail(id);
  }
}
