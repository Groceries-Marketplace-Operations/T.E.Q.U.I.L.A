import { BadRequestException, Body, Controller, Get, Header, Param, ParseUUIDPipe, Post, Put, Query, Res, UseGuards } from '@nestjs/common';
import type { Response } from 'express';
import { CurrentUser } from '../auth/decorators/current-user.decorator';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { JwtUser } from '../auth/types/jwt-user.interface';
import { HoursApprovalService, ApprovalPeopleInput, ApprovalFilters } from './hours-approval.service';

@Controller('hours-approvals')
@UseGuards(JwtAuthGuard)
export class HoursApprovalController {
  constructor(private readonly approvals: HoursApprovalService) {}

  @Get('access')
  @Header('Cache-Control','private, no-store')
  access(@CurrentUser() user: JwtUser) { return this.approvals.access(user); }

  @Get('people')
  @Header('Cache-Control','private, no-store')
  people(@CurrentUser() user: JwtUser) { return this.approvals.people(user); }

  @Put('people')
  savePeople(@CurrentUser() user: JwtUser, @Body() input: ApprovalPeopleInput) {
    return this.approvals.savePeople(user,input);
  }

  @Get()
  @Header('Cache-Control','private, no-store')
  list(@CurrentUser() user: JwtUser, @Query() filters: ApprovalFilters) {
    return this.approvals.list(user,filters);
  }

  @Get(':id/file')
  @Header('Cache-Control','private, no-store')
  @Header('X-Content-Type-Options','nosniff')
  async download(@CurrentUser() user: JwtUser,@Param('id',ParseUUIDPipe) id:string,@Res() response:Response) {
    const {name,bytes}=await this.approvals.download(user,id);
    response.attachment(name).send(bytes);
  }

  @Get(':id')
  @Header('Cache-Control','private, no-store')
  detail(@CurrentUser() user: JwtUser,@Param('id',ParseUUIDPipe) id:string) {
    return this.approvals.detail(user,id);
  }

  private comment(body:unknown) {
    if (body == null) return undefined;
    if (typeof body !== 'object' || Array.isArray(body) || Object.keys(body).some(k=>k!=='comment')) {
      throw new BadRequestException('Solo se puede incluir un comentario al resolver la solicitud.');
    }
    return (body as {comment?:unknown}).comment;
  }

  @Post(':id/approve')
  approve(@CurrentUser() user: JwtUser,@Param('id',ParseUUIDPipe) id:string,@Body() input:unknown) {
    return this.approvals.approve(user,id,this.comment(input));
  }

  @Post(':id/reject')
  reject(@CurrentUser() user: JwtUser,@Param('id',ParseUUIDPipe) id:string,@Body() input:unknown) {
    return this.approvals.reject(user,id,this.comment(input));
  }
}
