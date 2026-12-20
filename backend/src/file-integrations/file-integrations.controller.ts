import { StockLayoutPreviewService } from './stock-layout-preview.service';
import { BadRequestException, Body, Controller, Delete, ForbiddenException, Get, Param, Patch, Post, Query, UploadedFile, UseGuards, UseInterceptors } from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import { ConfigService } from '@nestjs/config';
import { AccountRole, FileIntegrationKind } from '@prisma/client';
import { PermissionAccessService } from '../access-control/permission-access.service';
import { CurrentUser } from '../auth/decorators/current-user.decorator';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { RolesGuard } from '../auth/guards/roles.guard';
import { JwtUser } from '../auth/types/jwt-user.interface';
import { PrismaService } from '../prisma/prisma.service';
import { UpsertFileIntegrationRuleDto } from './dto/upsert-file-integration-rule.dto';
import { resolveStockSource, stockSourceOptions, assertStockTargetsInSource } from './stock-source.util';
import { dictionaryReport } from './sftp-dictionary-report';
import { FileIntegrationsService } from './file-integrations.service';
import { normalizeStockTargets, StockOverrideRule, transformSorianaStock } from './stock-transform.util';
import { parseStockListFilters, parseStockPage, StockControlItemService } from './stock-control-item.service';

@Controller('integrations/file-integrations')
@UseGuards(JwtAuthGuard, RolesGuard)
export class FileIntegrationsController {
  constructor(
    private readonly service: FileIntegrationsService,
    private readonly prisma: PrismaService,
    private readonly permissionAccess: PermissionAccessService,
    private readonly config: ConfigService,
    private readonly stockItems: StockControlItemService,
    private readonly stockLayoutPreview?: StockLayoutPreviewService,
  ) {}

  @Get('stock-sources')
  async stockSources(@CurrentUser() user: JwtUser) {
    await this.assertKindAccess(user, FileIntegrationKind.stock_transform);
    return stockSourceOptions(this.prisma);
  }

  @Get('stock-items')
  async stockItemsList(
    @CurrentUser() user: JwtUser,
    @Query('page') page: unknown = 1,
    @Query('search') search: unknown = '',
    @Query('status') status: unknown = 'all',
    @Query('sftpApplicationId') sftpApplicationId?: string,
  ) {
    await this.assertKindAccess(user, FileIntegrationKind.stock_transform);
    const filters = parseStockListFilters(page, search, status);
    return this.stockItems.list(filters.page, filters.search, filters.status, sftpApplicationId);
  }

  @Get('stock-items/engine')
  async stockEngine(@CurrentUser() user: JwtUser, @Query('sftpApplicationId') sftpApplicationId?: string) {
    await this.assertKindAccess(user, FileIntegrationKind.stock_transform);
    return this.stockItems.engine(sftpApplicationId);
  }

  @Patch('stock-items/engine')
  async setStockEngine(@CurrentUser() user: JwtUser, @Body() body: { enabled?: boolean; runTimes?: string[] }, @Query('sftpApplicationId') sftpApplicationId?: string) {
    await this.assertKindAccess(user, FileIntegrationKind.stock_transform, 'configure');
    return this.stockItems.configureEngine(body ?? {}, user.id, sftpApplicationId);
  }

  @Get('stock-items/:id')
  async stockItem(@Param('id') id: string, @CurrentUser() user: JwtUser, @Query('sftpApplicationId') sftpApplicationId?: string) {
    await this.assertKindAccess(user, FileIntegrationKind.stock_transform);
    return this.stockItems.get(id, sftpApplicationId);
  }

  @Post('stock-items/check')
  async checkStockItem(@CurrentUser() user: JwtUser,
    @Body() body: { appShopId?: string; appShopIds?: string[]; upc?: string; upcs?: string[];
      conditions?: StockOverrideRule[];
      active?: boolean; groupId?: string }, @Query('sftpApplicationId') sftpApplicationId?: string) {
    await this.assertKindAccess(user, FileIntegrationKind.stock_transform, 'configure');
    return this.stockItems.check(body, body.groupId, sftpApplicationId);
  }

  @Post('stock-items')
  async createStockItem(@CurrentUser() user: JwtUser,
    @Body() body: { appShopId?: string; appShopIds?: string[]; upc?: string; upcs?: string[]; conditions?: StockOverrideRule[]; active?: boolean }, @Query('sftpApplicationId') sftpApplicationId?: string) {
    await this.assertKindAccess(user, FileIntegrationKind.stock_transform, 'configure');
    return this.stockItems.create(body, user.id, sftpApplicationId);
  }

  @Post('stock-items/bulk')
  async createStockItemsBulk(@CurrentUser() user: JwtUser,
    @Body() body: { shopIds?: string[]; upc?: string; upcs?: string[]; conditions?: StockOverrideRule[]; active?: boolean }, @Query('sftpApplicationId') sftpApplicationId?: string) {
    await this.assertKindAccess(user, FileIntegrationKind.stock_transform, 'configure');
    return this.stockItems.createBulk(body, user.id, sftpApplicationId);
  }

  @Patch('stock-items/:id')
  async updateStockItem(@Param('id') id: string, @CurrentUser() user: JwtUser,
    @Body() body: { appShopId?: string; appShopIds?: string[]; upc?: string; upcs?: string[]; conditions?: StockOverrideRule[]; active?: boolean }, @Query('sftpApplicationId') sftpApplicationId?: string) {
    await this.assertKindAccess(user, FileIntegrationKind.stock_transform, 'configure');
    return this.stockItems.update(id, body, user.id, sftpApplicationId);
  }

  @Delete('stock-items/:id')
  async deleteStockItem(@Param('id') id: string, @CurrentUser() user: JwtUser, @Query('sftpApplicationId') sftpApplicationId?: string) {
    await this.assertKindAccess(user, FileIntegrationKind.stock_transform, 'configure');
    return this.stockItems.remove(id, user.id, sftpApplicationId);
  }

  @Get('sftp-options')
  async sftpOptions(@CurrentUser() user: JwtUser, @Query('kind') kind?: string) {
    if (kind === FileIntegrationKind.complex_promotion_reader) {
      await this.assertKindAccess(user, FileIntegrationKind.complex_promotion_reader, 'configure');
      return this.prisma.sftpApplication.findMany({
        where: { deletedAt: null, purpose: 'promotions' },
        select: { id: true, name: true, active: true },
        orderBy: { name: 'asc' },
      });
    }
    if (kind !== undefined) throw new BadRequestException('Invalid SFTP options kind');
    await this.assertKindAccess(user, FileIntegrationKind.price_filter, 'configure');
    return this.prisma.sftpApplication.findMany({
      where: { deletedAt: null },
      select: { id: true, name: true, host: true, active: true },
      orderBy: { name: 'asc' },
    });
  }

  @Get('sftp-dictionary')
  async dictionary(@CurrentUser() user: JwtUser) {
    if (!user.roles.some(role => role === AccountRole.admin || role === AccountRole.super_admin)
        || !(await this.permissionAccess.can(user, ['integrations.sftp_processing']))) {
      throw new ForbiddenException('You do not have permission to access the SFTP dictionary');
    }
    const accounts = await this.prisma.sftpApplication.findMany({
      where: { deletedAt: null },
      select: {
        id: true, name: true, active: true,
        dictionarySnapshot: { select: { report: true } },
        offerMenuUploadRules: { where: { deletedAt: null }, select: { id: true, name: true, active: true, filePattern: true, scheduleHours: true, timezone: true } },
        brand: { select: { brandId: true, brandName: true } },
        brandLinks: {
          where: { brand: { deletedAt: null } },
          orderBy: { brand: { brandName: 'asc' } },
          select: { brand: { select: { brandId: true, brandName: true } } },
        },
        fileIntegrationRules: {
          where: { deletedAt: null },
          select: { id: true, name: true, kind: true, active: true, filePattern: true,
            intervalMinutes: true, dailyTime: true, stockRunTimes: true, timezone: true, nextRunAt: true, lastRunAt: true },
          orderBy: { name: 'asc' },
        },
        sftpApiRules: {
          select: { id: true, active: true, fileRegex: true, delimiter: true, hasHeader: true,
            mapping: true, schedules: true, timeZone: true, nextRunAt: true, lastReadAt: true,
            brand: { select: { brandName: true } } },
        },
      },
      orderBy: { name: 'asc' },
    });
    return accounts.map(({ dictionarySnapshot, brandLinks, brand, ...account }) => {
      const brands = brandLinks.length ? brandLinks.map(link => link.brand) : brand ? [brand] : [];
      return {
        ...account, brands,
        // The existing dictionary searches and displays this single label.
        brand: brands.length ? { brandName: brands.map(item => item.brandName).join(' · ') } : null,
        snapshot: dictionaryReport(dictionarySnapshot?.report ?? null),
      };
    });
  }

  @Get('stock-capabilities')
  async stockCapabilities(@CurrentUser() user: JwtUser) {
    await this.assertKindAccess(user, FileIntegrationKind.stock_transform);
    return { remoteWriteEnabled: this.config.get('FILE_INTEGRATIONS_REMOTE_WRITE_ENABLED', 'false') === 'true' };
  }

  @Get('stock-shops')
  async stockShops(@CurrentUser() user: JwtUser, @Query('sftpApplicationId') sftpApplicationId?: string) {
    await this.assertKindAccess(user, FileIntegrationKind.stock_transform);
    const source = await resolveStockSource(this.prisma, sftpApplicationId);
    return this.prisma.shop.findMany({
      where: { deletedAt: null, brandId: { in: source.brands.map(b => b.id) } },
      select: { id: true, shopId: true, appShopId: true, name: true, city: true,
        brand: { select: { brandName: true } } },
      orderBy: { appShopId: 'asc' },
    });
  }

  @Get('stock-responsibles')
  async stockResponsibles(@CurrentUser() user: JwtUser) {
    await this.assertKindAccess(user, FileIntegrationKind.stock_transform, 'configure');
    return this.prisma.account.findMany({
      where: { deletedAt: null, roles: { hasSome: [AccountRole.admin, AccountRole.super_admin] } },
      select: { id: true, name: true, email: true },
      orderBy: { name: 'asc' },
    });
  }

  @Get('stock-rules')
  async stockRules(
    @CurrentUser() user: JwtUser,
    @Query('page') page: unknown = 1,
    @Query('search') search: unknown = '',
    @Query('status') status: unknown = 'all',
  ) {
    await this.assertKindAccess(user, FileIntegrationKind.stock_transform);
    const filters = parseStockListFilters(page, search, status);
    return this.service.stockCatalog(filters.page, filters.search, filters.status);
  }

  @Get('stock-rules/:id')
  async stockRule(@Param('id') id: string, @CurrentUser() user: JwtUser) {
    await this.assertRuleAccess(user, id);
    return this.service.stockRule(id);
  }

  @Post('stock-layout-preview')
  @UseInterceptors(FileInterceptor('file', { limits: { fileSize: 12 * 1024 * 1024 } }))
  async previewLayout(@CurrentUser() user: JwtUser, @UploadedFile() file?: Express.Multer.File,
    @Query('sftpApplicationId') sftpApplicationId?: string) {
    await this.assertKindAccess(user, FileIntegrationKind.stock_transform, 'configure');
    if (!sftpApplicationId) throw new BadRequestException('Selecciona una cuenta SFTP.');
    return this.stockLayoutPreview!.preview(sftpApplicationId, file);
  }

  @Post('stock-preview')
  @UseInterceptors(FileInterceptor('file', { limits: { fileSize: 12 * 1024 * 1024 } }))
  async stockPreview(
    @CurrentUser() user: JwtUser,
    @UploadedFile() file: Express.Multer.File,
    @Body() body: { stockRules?: string; stockTargets?: string },
    @Query('sftpApplicationId') sftpApplicationId?: string,
  ) {
    await this.assertKindAccess(user, FileIntegrationKind.stock_transform, 'configure');
    if (!file?.buffer) throw new BadRequestException('Selecciona un archivo CSV de stock');
    let rules: unknown;
    let targets: unknown;
    try { rules = JSON.parse(body.stockRules ?? '[]'); targets = JSON.parse(body.stockTargets ?? ''); }
    catch { throw new BadRequestException('Invalid stock rule or target JSON'); }
    try {
      const normalizedTargets = normalizeStockTargets(targets);
      const source = await resolveStockSource(this.prisma, sftpApplicationId);
      assertStockTargetsInSource(source, normalizedTargets.map(t => t.appShopId));
      const wildcardShops = normalizedTargets.filter(target => target.upc === '*').map(target => target.appShopId);
      const specific = wildcardShops.length ? await this.prisma.stockControlItemRule.findMany({
        where: { sftpApplicationId: source.id, appShopId: { in: wildcardShops }, upc: { not: '*' }, active: true, deletedAt: null },
        select: { appShopId: true, upc: true },
      }) : [];
      const excluded = new Set((specific.length ? normalizeStockTargets(specific) : [])
        .map(row => row.appShopId + String.fromCharCode(0) + row.upc));
      const result = transformSorianaStock(file.buffer.toString('utf8'), rules, normalizedTargets,
        source.stockLayout.stockColumn - 1, null, excluded, source.stockLayout);
      return { rowsRead: result.rowsRead, rowsChanged: result.rowsChanged, rowsExcluded: result.rowsExcluded,
        rowsTargeted: result.rowsTargeted, missingTargetCount: result.missingTargetCount,
        missingTargets: result.missingTargets, hasHeader: result.hasHeader,
        byRule: result.byRule, customChanges: result.customChanges, samples: result.samples };
    } catch (error) {
      throw new BadRequestException(error instanceof Error ? error.message : 'Archivo CSV de stock inválido');
    }
  }

  @Get('rules/:kind')
  async list(@Param('kind') value: string, @CurrentUser() user: JwtUser) {
    const kind = value as FileIntegrationKind;
    if (!Object.values(FileIntegrationKind).includes(kind)) throw new BadRequestException('Invalid integration kind');
    await this.assertKindAccess(user, kind);
    return this.service.list(kind);
  }

  @Post('rules')
  async create(@Body() dto: UpsertFileIntegrationRuleDto, @CurrentUser() user: JwtUser) {
    await this.assertKindAccess(user, dto.kind, 'configure');
    return this.service.create(dto, user.id);
  }

  @Patch('rules/:id')
  async update(@Param('id') id: string, @Body() dto: UpsertFileIntegrationRuleDto, @CurrentUser() user: JwtUser) {
    await this.assertRuleAccess(user, id, 'configure');
    await this.assertKindAccess(user, dto.kind, 'configure');
    return this.service.update(id, dto, user.id);
  }

  @Delete('rules/:id')
  async remove(@Param('id') id: string, @CurrentUser() user: JwtUser) {
    await this.assertRuleAccess(user, id, 'configure');
    return this.service.remove(id);
  }

  @Post('rules/:id/run')
  async run(@Param('id') id: string, @CurrentUser() user: JwtUser) {
    await this.assertRuleAccess(user, id, 'execute');
    return this.service.run(id, user.id);
  }

  @Post('rules/:id/stop')
  async stop(@Param('id') id: string, @CurrentUser() user: JwtUser) {
    await this.assertRuleAccess(user, id, 'execute');
    return this.service.stop(id);
  }

  @Get('rules/:id/executions')
  async executions(@Param('id') id: string, @Query('page') page: unknown = 1, @CurrentUser() user: JwtUser) {
    await this.assertRuleAccess(user, id);
    return this.service.executions(id, parseStockPage(page));
  }

  @Get('executions/:executionId/files/:fileName')
  async download(@Param('executionId') executionId: string, @Param('fileName') fileName: string, @CurrentUser() user: JwtUser) {
    const execution = await this.prisma.fileIntegrationExecution.findUnique({
      where: { id: executionId },
      select: { rule: { select: { kind: true, deletedAt: true } } },
    });
    if (!execution?.rule || execution.rule.deletedAt) throw new BadRequestException('Integration execution not found');
    await this.assertKindAccess(user, execution.rule.kind);
    return this.service.download(executionId, fileName);
  }

  private async assertRuleAccess(user: JwtUser, ruleId: string, action: 'view' | 'configure' | 'execute' = 'view') {
    const rule = await this.prisma.fileIntegrationRule.findFirst({
      where: { id: ruleId, deletedAt: null },
      select: { kind: true },
    });
    if (!rule) throw new BadRequestException('File integration rule not found');
    await this.assertKindAccess(user, rule.kind, action);
  }

  private async assertKindAccess(user: JwtUser, kind: FileIntegrationKind, action: 'view' | 'configure' | 'execute' = 'view') {
    if ((kind === FileIntegrationKind.price_filter || kind === FileIntegrationKind.stock_transform)
      && !user.roles.includes(AccountRole.admin)
      && !user.roles.includes(AccountRole.super_admin)) {
      throw new ForbiddenException('Only administrators can access SFTP processing');
    }
    const basePermission = kind === FileIntegrationKind.complex_promotion_reader
      ? 'integrations.promotions_sftp'
      : kind === FileIntegrationKind.price_filter || kind === FileIntegrationKind.stock_transform
        ? 'integrations.sftp_processing'
      : 'integrations.custom';
    const suffix = action === 'view' ? '' : `.${action}`;
    const allowedPermissions = [basePermission + suffix];
    if (kind === FileIntegrationKind.stock_transform) allowedPermissions.push('integrations.stock_control' + suffix);
    if (kind === FileIntegrationKind.price_filter) {
      allowedPermissions.push('integrations.sftp_filters' + suffix);
    }
    if (!(await this.permissionAccess.can(user, allowedPermissions))) {
      throw new ForbiddenException('You do not have permission to access this file integration');
    }
  }
}
