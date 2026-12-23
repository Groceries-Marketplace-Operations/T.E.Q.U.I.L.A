import { ListAutoOpenResultsDto } from './dto/list-auto-open-results.dto';
import {
  Body, Controller, Delete, Get, Header, Param, ParseIntPipe, ParseUUIDPipe, StreamableFile,
  Patch, Post, Query, DefaultValuePipe, UseGuards,
} from '@nestjs/common';
import { AccountRole } from '@prisma/client';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { RolesGuard } from '../auth/guards/roles.guard';
import { Permissions } from '../access-control/permissions.decorator';
import { Roles } from '../auth/decorators/roles.decorator';
import { AutoOpenPoolsService } from './auto-open-pools.service';
import { StoreMonitorQuery, StoreMonitorService } from './store-monitor.service';
import { storeMonitorWorkbook } from './store-monitor-export';
import { CreatePoolDto } from './dto/create-pool.dto';
import { UpdatePoolDto } from './dto/update-pool.dto';
import { SendNotificationDto } from './dto/send-notification.dto';
import { ListAutoOpenStoresDto } from './dto/list-auto-open-stores.dto';

@UseGuards(JwtAuthGuard, RolesGuard)
@Controller('integrations/auto-open')
@Permissions('integrations.forced_open')
export class AutoOpenPoolsController {
  constructor(private svc: AutoOpenPoolsService, private readonly monitor: StoreMonitorService) {}

  @Get('monitor')
  @Header('Cache-Control', 'private, no-store')
  async storeMonitor(@Query() query: StoreMonitorQuery) {
    return (await this.monitor.read(query)).response;
  }

  @Get('monitor.xlsx')
  @Header('Cache-Control', 'private, no-store')
  async downloadMonitor(@Query() query: StoreMonitorQuery) {
    const { download, response } = await this.monitor.read(query);
    const data = await storeMonitorWorkbook(download(), response.asOf, query.hours);
    return new StreamableFile(data, {
      type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      disposition: 'attachment; filename="Tequila-stores.xlsx"',
    });
  }

  @Get('capabilities')
  @Roles(AccountRole.admin, AccountRole.super_admin)
  capabilities() {
    return this.svc.capabilities();
  }

  @Get('pools')
  @Roles(AccountRole.admin, AccountRole.super_admin)
  list() {
    return this.svc.list();
  }

  @Post('pools')
  @Permissions('integrations.forced_open.configure')
  @Roles(AccountRole.admin, AccountRole.super_admin)
  create(@Body() dto: CreatePoolDto) {
    return this.svc.create(dto);
  }

  @Patch('pools/:id')
  @Permissions('integrations.forced_open.configure')
  @Roles(AccountRole.admin, AccountRole.super_admin)
  update(@Param('id') id: string, @Body() dto: UpdatePoolDto) {
    return this.svc.update(id, dto);
  }

  @Delete('pools/:id')
  @Permissions('integrations.forced_open.configure')
  @Roles(AccountRole.admin, AccountRole.super_admin)
  remove(@Param('id') id: string) {
    return this.svc.remove(id);
  }

  @Post('pools/:id/run')
  @Permissions('integrations.forced_open.execute')
  @Roles(AccountRole.admin, AccountRole.super_admin)
  runNow(@Param('id') id: string) {
    return this.svc.runNow(id);
  }

  @Get('pools/:id/executions')
  @Roles(AccountRole.admin, AccountRole.super_admin)
  executions(
    @Param('id') id: string,
    @Query('page', new DefaultValuePipe(1), ParseIntPipe) page: number,
    @Query('limit', new DefaultValuePipe(20), ParseIntPipe) limit: number,
  ) {
    return this.svc.listExecutions(id, page, limit);
  }

  @Get('pools/:id/executions/:executionId')
  @Roles(AccountRole.admin, AccountRole.super_admin)
  getExecution(
    @Param('id', ParseUUIDPipe) id: string,
    @Param('executionId', ParseUUIDPipe) executionId: string,
  ) {
    return this.svc.getExecution(id, executionId);
  }

  @Get('pools/:id/executions/:executionId/results.xlsx')
  @Header('Cache-Control', 'no-store')
  @Roles(AccountRole.admin, AccountRole.super_admin)
  async exportResults(
    @Param('id', ParseUUIDPipe) id: string,
    @Param('executionId', ParseUUIDPipe) executionId: string,
    @Query() query: ListAutoOpenResultsDto,
  ) {
    const data = await this.svc.exportResults(id, executionId, query);
    return new StreamableFile(data, {
      type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      disposition: 'attachment; filename="Auto-Open-' + executionId + '.xlsx"',
    });
  }

  @Get('pools/:id/executions/:executionId/results')
  @Roles(AccountRole.admin, AccountRole.super_admin)
  results(
    @Param('id', ParseUUIDPipe) id: string,
    @Param('executionId', ParseUUIDPipe) executionId: string,
    @Query() query: ListAutoOpenResultsDto,
  ) {
    return this.svc.listResults(id, executionId, query);
  }

  @Get('pools/:id/stores')
  @Roles(AccountRole.admin, AccountRole.super_admin)
  stores(@Param('id') id: string, @Query() query: ListAutoOpenStoresDto) {
    return this.svc.listStores(id, query);
  }

  @Post('notify')
  @Permissions('integrations.forced_open.execute')
  @Roles(AccountRole.admin, AccountRole.super_admin)
  notify(@Body() dto: SendNotificationDto) {
    return this.svc.sendNotification(dto);
  }
}
