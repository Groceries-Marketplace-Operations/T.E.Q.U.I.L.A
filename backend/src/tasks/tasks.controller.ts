import { BadRequestException, Body, Controller, DefaultValuePipe, Get, NotFoundException, Param, ParseEnumPipe, ParseIntPipe, ParseUUIDPipe, Patch, Post, Query, Res, UploadedFile, UseGuards, UseInterceptors } from '@nestjs/common';
import { Response } from 'express';
import * as ExcelJS from 'exceljs';
import { FileInterceptor } from '@nestjs/platform-express';
import { diskStorage, memoryStorage } from 'multer';
import { stat, unlink } from 'fs/promises';
import { createReadStream, mkdirSync } from 'fs';
import { extname, join } from 'path';
import { randomUUID } from 'crypto';
import { pipeline } from 'stream/promises';
import { AccountRole, Country, TaskPriority, TaskStatus } from '@prisma/client';
import { UpdateTaskPriorityDto } from './dto/update-task-priority.dto';
import { CurrentUser } from '../auth/decorators/current-user.decorator';
import { JwtUser } from '../auth/types/jwt-user.interface';
import { Roles } from '../auth/decorators/roles.decorator';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { RolesGuard } from '../auth/guards/roles.guard';
import { Permissions } from '../access-control/permissions.decorator';
import { HoursRecoveryService } from './hours-recovery.service';
import { BUSINESS_HOURS_PERMISSION } from './task-type-access';
import { BlockStepDto } from './dto/block-step.dto';
import { AssignStepDto } from './dto/assign-step.dto';
import { BulkReassignTasksDto } from './dto/bulk-reassign-tasks.dto';
import { CompleteStepDto } from './dto/complete-step.dto';
import { CreateTaskDto } from './dto/create-task.dto';
import { FailStepDto } from './dto/fail-step.dto';
import { TasksService } from './tasks.service';
import { TaskValidationService } from './task-validation.service';
import {
  buildCreateStoresImportTemplate,
  CREATE_STORES_XLSX_MIME,
  isAllowedCreateStoresXlsxMime,
  MAX_CREATE_STORES_IMPORT_BYTES,
} from './create-stores-completion';
import {
  buildCreateBrandImportTemplate,
  CREATE_BRAND_XLSX_MIME,
  isAllowedCreateBrandXlsxMime,
  MAX_CREATE_BRAND_IMPORT_BYTES,
} from './create-brand-completion';

@Controller('tasks')
@Permissions('tasks.view')
@UseGuards(JwtAuthGuard, RolesGuard)
export class TasksController {
  constructor(
    private tasksService: TasksService,
    private taskValidation: TaskValidationService,
    private hoursRecovery?: HoursRecoveryService,
  ) {}

  @Get()
  @Roles(AccountRole.user, AccountRole.bpo, AccountRole.admin, AccountRole.super_admin, AccountRole.director)
  findAll(
    @CurrentUser() u: JwtUser,
    @Query('page', new DefaultValuePipe(1), ParseIntPipe) page: number,
    @Query('limit', new DefaultValuePipe(25), ParseIntPipe) limit: number,
    @Query('q') q?: string,
    @Query('status') status?: TaskStatus,
    @Query('brandId') brandId?: string,
    @Query('sectionId') sectionId?: string,
    @Query('country', new ParseEnumPipe(Country, { optional: true })) country?: Country,
    @Query('taskTypeId', new ParseUUIDPipe({ optional: true })) taskTypeId?: string,
    @Query('priority', new ParseEnumPipe(TaskPriority, { optional: true })) priority?: TaskPriority,
    @Query('assignedToId', new ParseUUIDPipe({ optional: true })) assignedToId?: string,
    @Query('createdById', new ParseUUIDPipe({ optional: true })) createdById?: string,
  ) {
    return this.tasksService.findAll(u.roles, u.id, u.sectionId, {
      page,
      limit,
      q,
      status,
      brandId,
      sectionId,
      country,
      taskTypeId,
      priority,
      assignedToId,
      createdById,
    });
  }

  @Get('filter-options')
  @Roles(AccountRole.user, AccountRole.bpo, AccountRole.admin, AccountRole.super_admin, AccountRole.director)
  filterOptions(@CurrentUser() u: JwtUser) {
    return this.tasksService.filterOptions(u.roles, u.id, u.sectionId);
  }

  @Get('shop-options')
  @Permissions('tasks.create')
  @Roles(AccountRole.user, AccountRole.bpo, AccountRole.admin, AccountRole.super_admin)
  shopOptions(
    @Query('brandId', ParseUUIDPipe) brandId: string,
    @Query('q') q?: string,
    @Query('limit', new DefaultValuePipe(75), ParseIntPipe) limit?: number,
  ) {
    return this.tasksService.shopOptions(brandId, q, limit);
  }

  @Get('dashboard-summary')
  @Roles(AccountRole.user, AccountRole.bpo, AccountRole.admin, AccountRole.super_admin, AccountRole.director)
  dashboardSummary(@CurrentUser() u: JwtUser) {
    return this.tasksService.dashboardSummary(u.roles, u.id, u.sectionId);
  }

  @Get('templates/grocery-menu.xlsx')
  @Permissions('tasks.create')
  @Roles(AccountRole.user, AccountRole.bpo, AccountRole.admin, AccountRole.super_admin)
  async groceryMenuTemplate(@Res() response: Response) {
    const workbook = new ExcelJS.Workbook();
    workbook.creator = 'Tequila 1.0';
    const categories = workbook.addWorksheet('Categories');
    categories.addRow(['app_category_id', 'category_name']);
    categories.addRow(['beverages', 'Beverages']);
    categories.addRow(['snacks', 'Snacks']);
    const items = workbook.addWorksheet('Items');
    items.addRow(['app_shop_id', 'app_item_id', 'UPC', 'item_name', 'category_id', 'price', 'discount']);
    items.addRow(['STORE_001', 'ITEM_001', '750100000001', 'Sparkling Water 600 ml', 'beverages', 25, 0]);
    items.addRow(['STORE_001', 'ITEM_002', '750100000002', 'Potato Chips 45 g', 'snacks', 32, 28]);
    for (const sheet of [categories, items]) {
      sheet.getRow(1).font = { bold: true, color: { argb: 'FFFFFFFF' } };
      sheet.getRow(1).fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFFF6900' } };
      sheet.views = [{ state: 'frozen', ySplit: 1 }];
      sheet.columns.forEach(column => { column.width = 22; });
      sheet.autoFilter = { from: { row: 1, column: 1 }, to: { row: 1, column: sheet.columnCount } };
    }
    const buffer = await workbook.xlsx.writeBuffer();
    response.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    response.setHeader('Content-Disposition', 'attachment; filename="tequila-grocery-menu-template.xlsx"');
    response.send(Buffer.from(buffer));
  }

  @Get('templates/add-shops.xlsx')
  @Permissions('tasks.create')
  @Roles(AccountRole.user, AccountRole.bpo, AccountRole.admin, AccountRole.super_admin)
  async addShopsTemplate(@Res() response: Response) {
    const workbook = new ExcelJS.Workbook();
    workbook.creator = 'Tequila 1.0';
    const sheet = workbook.addWorksheet('Shops');
    sheet.addRow([
      'shop_id', 'app_shop_id', 'picking_model', 'driver_cash_blocked',
      'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday',
    ]);
    sheet.addRow([
      '5764607795237028465', 'MX-SORIANA-001', 'store_picking', true,
      '08:00-22:00', '08:00-22:00', '08:00-22:00', '08:00-22:00', '08:00-22:00', '08:00-22:00', 'Closed',
    ]);
    sheet.addRow([
      '5764607795237028466', 'MX-SORIANA-002', 'qr_code_2in1', true,
      '00:00-24:00', '00:00-24:00', '00:00-24:00', '00:00-24:00', '00:00-24:00', '09:00-18:00', '09:00-18:00',
    ]);
    const header = sheet.getRow(1);
    header.font = { bold: true, color: { argb: 'FFFFFFFF' } };
    header.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFFF6200' } };
    header.alignment = { vertical: 'middle', horizontal: 'center' };
    sheet.views = [{ state: 'frozen', ySplit: 1 }];
    sheet.autoFilter = { from: 'A1', to: 'K1' };
    sheet.columns.forEach((column, index) => { column.width = index < 4 ? 24 : 18; });
    for (let row = 2; row <= 1001; row += 1) {
      sheet.getCell(row, 3).dataValidation = {
        type: 'list', allowBlank: false,
        formulae: ['"store_picking,qr_code_2in1,prepaid_card_2in1"'],
      };
      sheet.getCell(row, 4).dataValidation = { type: 'list', allowBlank: true, formulae: ['"TRUE,FALSE"'] };
    }
    const instructions = workbook.addWorksheet('Instructions');
    instructions.addRows([
      ['Field', 'Requirement'],
      ['shop_id', 'Required. DiDi shop_id: exactly 19 digits and begins with 57.'],
      ['app_shop_id', 'Required. Store identifier used by the selected brand application.'],
      ['picking_model', 'Required: store_picking, qr_code_2in1, or prepaid_card_2in1.'],
      ['driver_cash_blocked', 'Optional. Defaults to TRUE. Use FALSE only when explicitly authorized.'],
      ['Monday ... Sunday', 'Use HH:MM-HH:MM, comma-separated split ranges, 00:00-24:00, or Closed.'],
    ]);
    instructions.getRow(1).font = { bold: true };
    instructions.columns = [{ width: 28 }, { width: 90 }];
    const buffer = await workbook.xlsx.writeBuffer();
    response.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    response.setHeader('Content-Disposition', 'attachment; filename="tequila-add-shops-template.xlsx"');
    response.send(Buffer.from(buffer));
  }

  @Get('templates/create-stores.xlsx')
  @Permissions('tasks.execute')
  @Roles(AccountRole.bpo, AccountRole.admin, AccountRole.super_admin)
  async createStoresTemplate(@Res() response: Response) {
    const buffer = await buildCreateStoresImportTemplate();
    response.setHeader('Content-Type', CREATE_STORES_XLSX_MIME);
    response.setHeader('Content-Disposition', 'attachment; filename="tequila-created-stores-template.xlsx"');
    response.send(buffer);
  }

  @Get('templates/create-brand.xlsx')
  @Permissions('tasks.execute')
  @Roles(AccountRole.bpo, AccountRole.admin, AccountRole.super_admin)
  async createBrandTemplate(@Res() response: Response) {
    const buffer = await buildCreateBrandImportTemplate();
    response.setHeader('Content-Type', CREATE_BRAND_XLSX_MIME);
    response.setHeader('Content-Disposition', 'attachment; filename="tequila-created-brand-template.xlsx"');
    response.send(buffer);
  }

  @Get('assignable-bpos')
  @Permissions('tasks.assign')
  @Roles(AccountRole.admin, AccountRole.super_admin)
  assignableBpos(@CurrentUser() u: JwtUser) {
    return this.tasksService.assignableBpos(u);
  }

  @Get(':id')
  @Roles(AccountRole.user, AccountRole.bpo, AccountRole.admin, AccountRole.super_admin, AccountRole.director)
  async findOne(@Param('id') id: string, @CurrentUser() u: JwtUser) {
    const task=await this.tasksService.findOne(id, { roles: u.roles, accountId: u.id, sectionId: u.sectionId });
    return this.hoursRecovery!.detail(task,u);
  }

  @Post(':id/retry-hours')
  @Permissions('tasks.create', BUSINESS_HOURS_PERMISSION)
  @Roles(AccountRole.user, AccountRole.bpo, AccountRole.admin, AccountRole.super_admin, AccountRole.director)
  retryHours(@Param('id',ParseUUIDPipe) id:string,@CurrentUser() u:JwtUser) {
    return this.hoursRecovery!.retry(id,u);
  }

  @Post()
  @Permissions('tasks.create')
  @Roles(AccountRole.user, AccountRole.bpo, AccountRole.admin, AccountRole.super_admin)
  create(@CurrentUser() u: JwtUser, @Body() dto: CreateTaskDto) {
    return this.tasksService.create(dto, u);
  }

  @Patch(':id/priority')
  @Permissions('tasks.assign')
  @Roles(AccountRole.admin, AccountRole.super_admin)
  updatePriority(@Param('id', ParseUUIDPipe) id: string, @Body() dto: UpdateTaskPriorityDto, @CurrentUser() u: JwtUser) {
    return this.tasksService.updatePriority(id, dto.priority, u);
  }

  @Patch('bulk-reassign')
  @Permissions('tasks.assign')
  @Roles(AccountRole.admin, AccountRole.super_admin)
  bulkReassign(@Body() dto: BulkReassignTasksDto, @CurrentUser() u: JwtUser) {
    return this.tasksService.bulkReassign(dto.taskIds, dto.accountId, u);
  }

  @Get('validation-assistant/:taskTypeId/context')
  @Permissions('tasks.create')
  @Roles(AccountRole.user, AccountRole.bpo, AccountRole.admin, AccountRole.super_admin)
  assistantContext(@Param('taskTypeId') taskTypeId: string, @CurrentUser() u: JwtUser) {
    return this.taskValidation.getContext(taskTypeId, u);
  }

  @Post('validation-assistant/:taskTypeId/message')
  @Permissions('tasks.create')
  @Roles(AccountRole.user, AccountRole.bpo, AccountRole.admin, AccountRole.super_admin)
  assistantMessage(
    @Param('taskTypeId') taskTypeId: string,
    @Body() body: { question?: string; locale?: string },
    @CurrentUser() u: JwtUser,
  ) {
    return this.taskValidation.answer(taskTypeId, body.question?.trim() ?? '', body.locale, u);
  }

  @Patch(':id/steps/:stepId/complete')
  @Permissions('tasks.execute')
  @Roles(AccountRole.bpo, AccountRole.admin, AccountRole.super_admin)
  completeStep(
    @Param('id') id: string,
    @Param('stepId') stepId: string,
    @Body() dto: CompleteStepDto,
    @CurrentUser() u: JwtUser,
  ) {
    return this.tasksService.completeStep(id, stepId, dto.result, dto.note, u);
  }

  @Post(':id/steps/:stepId/import-created-stores')
  @Permissions('tasks.execute')
  @Roles(AccountRole.bpo, AccountRole.admin, AccountRole.super_admin)
  @UseInterceptors(FileInterceptor('file', {
    storage: memoryStorage(),
    limits: { fileSize: MAX_CREATE_STORES_IMPORT_BYTES, files: 1 },
    fileFilter: (_, file, cb) => {
      const validExtension = extname(file.originalname).toLocaleLowerCase('en-US') === '.xlsx';
      const validMime = isAllowedCreateStoresXlsxMime(file.mimetype);
      const valid = validExtension && validMime;
      cb(valid ? null : new BadRequestException('Only .xlsx files are allowed'), valid);
    },
  }))
  importCreatedStores(
    @Param('id') id: string,
    @Param('stepId') stepId: string,
    @UploadedFile() file: Express.Multer.File,
    @CurrentUser() u: JwtUser,
  ) {
    if (!file) throw new BadRequestException('An XLSX file is required');
    return this.tasksService.importCreatedStores(id, stepId, file, u);
  }

  @Post(':id/steps/:stepId/import-created-brand')
  @Permissions('tasks.execute')
  @Roles(AccountRole.bpo, AccountRole.admin, AccountRole.super_admin)
  @UseInterceptors(FileInterceptor('file', {
    storage: memoryStorage(),
    limits: { fileSize: MAX_CREATE_BRAND_IMPORT_BYTES, files: 1 },
    fileFilter: (_, file, cb) => {
      const validExtension = extname(file.originalname).toLocaleLowerCase('en-US') === '.xlsx';
      const validMime = isAllowedCreateBrandXlsxMime(file.mimetype);
      const valid = validExtension && validMime;
      cb(valid ? null : new BadRequestException('Only .xlsx files are allowed'), valid);
    },
  }))
  importCreatedBrand(
    @Param('id') id: string,
    @Param('stepId') stepId: string,
    @UploadedFile() file: Express.Multer.File,
    @CurrentUser() u: JwtUser,
  ) {
    if (!file) throw new BadRequestException('An XLSX file is required');
    return this.tasksService.importCreatedBrand(id, stepId, file, u);
  }

  @Patch(':id/steps/:stepId/fail')
  @Permissions('tasks.execute')
  @Roles(AccountRole.bpo, AccountRole.admin, AccountRole.super_admin)
  failStep(
    @Param('id') id: string,
    @Param('stepId') stepId: string,
    @Body() dto: FailStepDto,
    @CurrentUser() u: JwtUser,
  ) {
    return this.tasksService.failStep(id, stepId, dto.failureReason, dto.note, u);
  }

  @Patch(':id/steps/:stepId/block')
  @Permissions('tasks.execute')
  @Roles(AccountRole.bpo, AccountRole.admin, AccountRole.super_admin)
  blockStep(
    @Param('id') id: string,
    @Param('stepId') stepId: string,
    @Body() dto: BlockStepDto,
    @CurrentUser() u: JwtUser,
  ) {
    return this.tasksService.blockStep(id, stepId, dto.note, u);
  }

  @Patch(':id/steps/:stepId/retry')
  @Permissions('tasks.execute')
  @Roles(AccountRole.bpo, AccountRole.admin, AccountRole.super_admin)
  retryStep(@Param('id') id: string, @Param('stepId') stepId: string, @CurrentUser() u: JwtUser) {
    return this.tasksService.retryStep(id, stepId, u);
  }

  @Patch(':id/steps/:stepId/force-retry')
  @Permissions('tasks.execute')
  @Roles(AccountRole.admin, AccountRole.super_admin)
  forceRetryStep(@Param('id') id: string, @Param('stepId') stepId: string, @CurrentUser() u: JwtUser) {
    return this.tasksService.forceRetryStep(id, stepId, u);
  }

  @Patch(':id/steps/:stepId/start')
  @Permissions('tasks.execute')
  @Roles(AccountRole.bpo, AccountRole.admin, AccountRole.super_admin)
  startStep(@Param('id') id: string, @Param('stepId') stepId: string, @CurrentUser() u: JwtUser) {
    return this.tasksService.startStep(id, stepId, u);
  }

  @Patch(':id/steps/:stepId/assign')
  @Permissions('tasks.assign')
  @Roles(AccountRole.admin, AccountRole.super_admin)
  assignStep(
    @Param('id') id: string,
    @Param('stepId') stepId: string,
    @Body() dto: AssignStepDto,
    @CurrentUser() u: JwtUser,
  ) {
    return this.tasksService.assignStep(id, stepId, dto.accountId, u);
  }

  @Get(':id/steps/:stepId/download')
  @Roles(AccountRole.user, AccountRole.bpo, AccountRole.admin, AccountRole.super_admin, AccountRole.director)
  async downloadExport(
    @Param('id') id: string,
    @Param('stepId') stepId: string,
    @Query('format') format: string | undefined,
    @CurrentUser() u: JwtUser,
    @Res() response: Response,
  ) {
    if (format !== undefined && format !== 'xlsx' && format !== 'json') {
      throw new BadRequestException('Export format must be xlsx or json');
    }
    const { fileKey, mimeType, content } = await this.tasksService.getStepExport(
      id,
      stepId,
      { roles: u.roles, accountId: u.id, sectionId: u.sectionId },
      format ?? 'xlsx',
    );
    let fileSize: number;
    if (content) {
      fileSize = content.length;
    } else {
      const filepath = join(process.cwd(), 'uploads', 'exports', fileKey);
      try {
        const fileStats = await stat(filepath);
        if (!fileStats.isFile()) throw new Error('Export path is not a file');
        fileSize = fileStats.size;
      } catch {
        throw new NotFoundException('Export file not found');
      }
    }

    response.setHeader('Content-Type', mimeType);
    response.setHeader('Content-Disposition', `attachment; filename="${fileKey}"`);
    response.setHeader('Content-Length', fileSize);
    response.setHeader('Cache-Control', 'private, no-store');
    response.setHeader('X-Content-Type-Options', 'nosniff');
    response.setHeader('X-Accel-Buffering', 'no');
    response.setHeader('Access-Control-Expose-Headers', 'Content-Disposition, Content-Length');

    if (content) {
      response.end(content);
      return;
    }

    const filepath = join(process.cwd(), 'uploads', 'exports', fileKey);
    try {
      await pipeline(createReadStream(filepath), response);
    } catch (error) {
      // A client can cancel a large download after the headers were sent. Do
      // not let the global JSON error handler write a second response.
      if (response.headersSent) {
        if (!response.destroyed) {
          response.destroy(error instanceof Error ? error : undefined);
        }
        return;
      }
      throw error;
    }
  }

  @Post('upload-excel')
  @Permissions('tasks.create')
  @Roles(AccountRole.user, AccountRole.bpo, AccountRole.admin, AccountRole.super_admin)
  @UseInterceptors(FileInterceptor('file', {
    storage: diskStorage({
      destination: join(process.cwd(), 'uploads', 'temp'),
      filename: (_, file, cb) => cb(null, `${randomUUID()}${extname(file.originalname)}`),
    }),
    fileFilter: (_, file, cb) => {
      const ok = /\.(xlsx|xls)$/i.test(file.originalname);
      cb(ok ? null : new BadRequestException('Only Excel files are allowed'), ok);
    },
    limits: { fileSize: 5 * 1024 * 1024 },
  }))
  async uploadExcel(
    @UploadedFile() file: Express.Multer.File,
    @Body('taskTypeId') taskTypeId: string,
    @Body('formFieldId') formFieldId: string,
    @CurrentUser() u: JwtUser,
  ) {
    if (!file) throw new BadRequestException('No file uploaded');
    if (!taskTypeId || !formFieldId) {
      await unlink(file.path).catch(() => undefined);
      throw new BadRequestException('Task type and file field are required');
    }
    return this.taskValidation.validateUpload(taskTypeId, formFieldId, file, u);
  }

  @Post('upload-image')
  @Permissions('tasks.create')
  @Roles(AccountRole.user, AccountRole.bpo, AccountRole.admin, AccountRole.super_admin)
  @UseInterceptors(FileInterceptor('file', {
    storage: diskStorage({
      destination: (_, __, cb) => {
        const destination = join(process.cwd(), 'uploads', 'task-assets');
        mkdirSync(destination, { recursive: true });
        cb(null, destination);
      },
      filename: (_, file, cb) => cb(null, `${randomUUID()}${extname(file.originalname).toLowerCase()}`),
    }),
    fileFilter: (_, file, cb) => {
      const ok = /\.(jpe?g|png)$/i.test(file.originalname)
        && ['image/jpeg', 'image/png'].includes(file.mimetype);
      cb(ok ? null : new BadRequestException('Only JPG, JPEG or PNG images are allowed'), ok);
    },
    limits: { fileSize: 5 * 1024 * 1024 },
  }))
  async uploadImage(
    @UploadedFile() file: Express.Multer.File,
    @Body('taskTypeId') taskTypeId: string,
    @Body('formFieldId') formFieldId: string,
    @CurrentUser() u: JwtUser,
  ) {
    if (!file) throw new BadRequestException('No image uploaded');
    if (!taskTypeId || !formFieldId) {
      await unlink(file.path).catch(() => undefined);
      throw new BadRequestException('Task type and image field are required');
    }
    return this.taskValidation.validateImageUpload(taskTypeId, formFieldId, file, u);
  }
}
