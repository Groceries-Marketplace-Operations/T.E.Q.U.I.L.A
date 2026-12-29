import { HoursApprovalService } from './hours-approval.service';
import { BadRequestException, Body, Controller, Get, NotFoundException, Param, ParseUUIDPipe, Post, Query, Res, UploadedFile, UseGuards, UseInterceptors } from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { Response } from 'express';
import { memoryStorage } from 'multer';
import { Permissions } from '../access-control/permissions.decorator';
import { CurrentUser } from '../auth/decorators/current-user.decorator';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { RolesGuard } from '../auth/guards/roles.guard';
import { JwtUser } from '../auth/types/jwt-user.interface';
import { BUSINESS_HOURS_HANDLER } from './business-hours';
import { BUSINESS_HOURS_PERMISSION, isBusinessHoursPilot } from './task-type-access';
import { HOURS_FILE_LIMIT } from './special-hours';
import { hoursApprovalExpiresAt, HoursReviewService } from './special-hours-review.service';
import { TaskValidationService } from './task-validation.service';
import { HoursCatalogService } from './hours-catalog.service';
import { SpecialHoursService } from './special-hours.service';

const upload = FileInterceptor('file', {storage:memoryStorage(), limits:{fileSize:HOURS_FILE_LIMIT, files:1, fields:5, fieldSize:512}});

@Controller('tasks/special-hours/:taskTypeId')
@UseGuards(JwtAuthGuard, RolesGuard)
@Permissions('tasks.create', BUSINESS_HOURS_PERMISSION)
export class SpecialHoursController {
  constructor(private readonly hours: SpecialHoursService, private readonly reviews: HoursReviewService,
    private readonly validation: TaskValidationService, private readonly catalog: HoursCatalogService,
    private readonly approvals: HoursApprovalService) {}

  private async checkScheduleAccess(type:string,user:JwtUser) {
    const task = await this.validation.assertTaskTypeAccess(type,user);
    if (!isBusinessHoursPilot(task)) {
      throw new BadRequestException('Select a business hours task.');
    }
  }

  // The two single-brand forms also save encrypted copies. Only the read-only
  // review routes accept these forms. Preview and scheduling stay pilot-only.
  private async checkReviewAccess(type:string,user:JwtUser) {
    const task = await this.validation.assertTaskTypeAccess(type,user);
    const [step] = task.stepDefinitions;
    if (task.stepDefinitions.length !== 1 || step.executionType !== 'automatic' ||
        ![BUSINESS_HOURS_HANDLER, 'schedule_update_dates', 'schedule_update_permanent'].includes(step.handler?.name ?? '')) {
      throw new NotFoundException('Select a business hours task.');
    }
  }

  @Get('guide/:lang')
  async guide(@Param('taskTypeId', ParseUUIDPipe) type: string, @Param('lang') lang: string,
    @CurrentUser() user: JwtUser, @Res() response: Response) {
    const task = await this.validation.assertTaskTypeAccess(type, user);
    const handlers = [BUSINESS_HOURS_HANDLER, 'schedule_update_dates', 'schedule_update_permanent'];
    if (!task.stepDefinitions.some(s => s.handler && handlers.includes(s.handler.name))) {
      throw new NotFoundException();
    }
    const name = lang === 'en' ? 'Tequila-Business-Hours-Guide.pdf'
      : lang === 'es' ? 'Tequila-Guia-de-horarios.pdf' : null;
    if (!name) throw new NotFoundException();
    const bytes = await readFile(join(process.cwd(), 'uploads', '.hours-examples', name))
      .catch(() => { throw new NotFoundException('Guide unavailable.'); });
    response.setHeader('Cache-Control', 'private, no-store');
    response.setHeader('X-Content-Type-Options', 'nosniff');
    response.attachment(name).send(bytes);
  }

  @Get('reviews')
  async list(@Param('taskTypeId',ParseUUIDPipe) type:string, @CurrentUser() user:JwtUser, @Res() response:Response) {
    await this.checkReviewAccess(type,user);
    response.setHeader('Cache-Control','private, no-store');
    response.json(await this.reviews.list(type,user));
  }

  @Get('reviews/:id')
  async original(@Param('taskTypeId',ParseUUIDPipe) type:string, @Param('id') id:string,
    @CurrentUser() user:JwtUser, @Res() response:Response) {
    await this.checkReviewAccess(type,user);
    const {name,bytes} = await this.reviews.download(id,type,user);
    response.setHeader('Cache-Control','private, no-store');
    response.setHeader('X-Content-Type-Options','nosniff');
    response.attachment(name).send(bytes);
  }

  @Get('examples')
  async examples(@Param('taskTypeId',ParseUUIDPipe) type:string,@CurrentUser() user:JwtUser,@Res() response:Response) {
    const examples=await this.hours.examples(type,user);
    response.setHeader('Cache-Control','private, no-store');
    response.json(examples.map(({key,label})=>({key,label})));
  }

  @Get('examples/:key')
  async example(@Param('taskTypeId',ParseUUIDPipe) type:string,@Param('key') key:string,
    @CurrentUser() user:JwtUser,@Res() response:Response) {
    const bytes=await this.hours.example(type,user,key);
    response.setHeader('Cache-Control','private, no-store');
    response.setHeader('X-Content-Type-Options','nosniff');
    response.attachment('Tequila-Example-'+key+'.xlsx').send(bytes);
  }

  @Get('brands')
  async brands(@Param('taskTypeId', ParseUUIDPipe) type: string, @CurrentUser() user: JwtUser) {
    await this.checkScheduleAccess(type,user);
    return this.catalog.brands();
  }

  @Get('shops/:brandId')
  async shops(@Param('taskTypeId', ParseUUIDPipe) type: string, @CurrentUser() user: JwtUser,
    @Param('brandId') brandId:string, @Query('q') q?:string, @Query('page') page?:string) {
    await this.checkScheduleAccess(type,user);
    return this.catalog.shops(brandId,q,page);
  }

  @Post('template')
  async generate(@Param('taskTypeId', ParseUUIDPipe) type:string, @CurrentUser() user:JwtUser,
    @Body() body:unknown, @Res() response:Response) {
    await this.checkScheduleAccess(type,user);
    const bytes = await this.catalog.template(body);
    response.setHeader('Cache-Control','private, no-store');
    response.attachment('Tequila-Business-Hours.xlsx').send(bytes);
  }

  @Get('template')
  async template(@Param('taskTypeId',ParseUUIDPipe) type:string,@CurrentUser() user:JwtUser,@Res() response:Response) {
    const buffer=await this.hours.template(type,user);
    response.setHeader('Cache-Control','private, no-store');
    response.attachment('Tequila-Business-Hours.xlsx').send(buffer);
  }

  @Post('preview')
  @UseInterceptors(upload)
  async preview(@Param('taskTypeId',ParseUUIDPipe) type: string, @CurrentUser() user: JwtUser,
    @UploadedFile() file: Express.Multer.File) {
    const plan = await this.hours.preview(type,user,file);
    const reviewId = !plan.errors && plan.groups.length
      ? await this.reviews.save(type,user,plan.weekly?(plan.special?'Weekly and special':'Weekly'):'Special dates',file.originalname,file.buffer)
      : null;
    return {...plan,reviewId};
  }

  // Recheck the same authorized workbook when the execution time changes.
  // A new signed preview binds the requested instant without storing another copy.
  @Post('reviews/:id/timing')
  async timing(@Param('taskTypeId',ParseUUIDPipe) type:string, @CurrentUser() user:JwtUser,
    @Param('id') id:string, @Body('scheduleAt') scheduleAt?:string, @Body('timeZone') timeZone?:string) {
    await this.checkScheduleAccess(type,user);
    if (hoursApprovalExpiresAt(id)<=Date.now()) {
      throw new BadRequestException('The preview expired or the store data changed. Upload the file again.');
    }
    const {name,bytes}=await this.reviews.download(id,type,user);
    const plan=await this.hours.preview(type,user,{originalname:name,buffer:bytes} as Express.Multer.File,{scheduleAt,timeZone});
    return {...plan,reviewId:id};
  }

  @Post('confirm')
  @UseInterceptors(upload)
  confirm(@Param('taskTypeId',ParseUUIDPipe) type: string, @CurrentUser() user: JwtUser,
    @UploadedFile() file: Express.Multer.File, @Body('confirmation') confirmation: string, @Body('reviewId') reviewId: string,
    @Body('scheduleAt') scheduleAt?:string, @Body('timeZone') timeZone?:string,
    @Body('approvalMode') approvalMode?:string) {
    return this.approvals.submit(type,user,file,confirmation,reviewId,{scheduleAt,timeZone},approvalMode);
  }
}
