import {
  BadRequestException, ConflictException, ForbiddenException, Injectable, NotFoundException,
} from '@nestjs/common';
import { AccountRole, HoursApprovalRequest, Prisma } from '@prisma/client';
import { createHash } from 'node:crypto';
import { PermissionAccessService } from '../access-control/permission-access.service';
import { SectionAccessService } from '../sections/section-access.service';
import { assertTaskInScope, isBusinessHoursPilot, taskTypeScope } from './task-type-access';
import { JwtUser } from '../auth/types/jwt-user.interface';
import { PrismaService } from '../prisma/prisma.service';
import { BUSINESS_HOURS_HANDLER } from './business-hours';
import { HoursSchedule } from './business-hours-schedule';
import { hoursApprovalExpiresAt, hoursFileExpiresAt, HoursReviewService } from './special-hours-review.service';
import { SpecialHoursService } from './special-hours.service';

export interface ApprovalPeopleInput { version: string; reviewerIds: string[]; observerIds: string[] }
export interface ApprovalFilters { search?: string; page?: number | string; status?: string; mine?: string | boolean }

const accountFields = {
  id:true, email:true, roles:true, sectionId:true, bpoPermissions:true, adminModules:true,
  hoursApprovalMember:{select:{mode:true}},
} as const;
const includePeople = {
  requester:{select:{id:true,name:true}},reviewer:{select:{id:true,name:true}},
  _count:{select:{tasks:true}},
} as const;
type FullRow = Prisma.HoursApprovalRequestGetPayload<{include: typeof includePeople}>;
type Db = Prisma.TransactionClient;
const changed = () => new ConflictException('Cambió el archivo, el catálogo o el permiso del solicitante. Se necesita una nueva solicitud.');
const unavailable = () => new ConflictException('La solicitud ya fue revisada o venció. Actualiza la bandeja.');
const denied = () => new ForbiddenException('Solo un aprobador asignado, distinto del solicitante, puede tomar esta decisión.');
const normalizeComment = (value: unknown, required: boolean) => {
  if (value !== undefined && (typeof value !== 'string' || value.length > 1000)) {
    throw new BadRequestException('El comentario debe ser texto de hasta 1000 caracteres.');
  }
  const text = value?.trim();
  if (required && !text) throw new BadRequestException('Indica qué debe corregir el solicitante.');
  return text || null;
};
const visibleStatus = (row: HoursApprovalRequest, now: Date) =>
  row.status === 'pending' && row.expiresAt <= now ? 'expired' : row.status;

@Injectable()
export class HoursApprovalService {
  constructor(private readonly prisma: PrismaService, private readonly hours: SpecialHoursService,
              private readonly reviews: HoursReviewService) {}

  private async actor(db:Db, id:string) {
    const user = await db.account.findFirst({where:{id,deletedAt:null}, select:accountFields});
    if (!user) throw new ForbiddenException('La cuenta no está disponible.');
    const canManage = user.roles.includes(AccountRole.super_admin);
    const canReview = user.hoursApprovalMember?.mode === 'reviewer';
    return {user,canManage,canReview,canViewAll:canManage || canReview || user.hoursApprovalMember?.mode === 'observer'};
  }

  private async lock(tx:Db) {
    // Roster changes and final decisions are serialized, without holding locks during file parsing.
    await tx.$queryRaw`SELECT pg_advisory_xact_lock(732943002)::text`;
  }

  private async anotherReviewer(db:Db, requesterId:string) {
    return Boolean(await db.hoursApprovalMember.findFirst({
      where:{mode:'reviewer',accountId:{not:requesterId},account:{deletedAt:null}},select:{accountId:true},
    }));
  }

  async access(user:JwtUser) {
    const {user:actor,canReview,canManage,canViewAll}=await this.actor(this.prisma,user.id);
    const type = await this.prisma.taskType.findFirst({
      where:{active:true,deletedAt:null,stepDefinitions:{some:{handler:{name:BUSINESS_HOURS_HANDLER}}}},select:{id:true,submissionPolicy:{select:{approvalRequired:true}}},
    });
    const approvalRequired=type?.submissionPolicy?.approvalRequired ?? true;
    let canSubmit=false;
    if (type) {
      try { await this.hours.context(type.id,actor); canSubmit=true; }
      catch (e) {
        if (!(e instanceof ForbiddenException || e instanceof NotFoundException || e instanceof BadRequestException)) throw e;
      }
    }
    const hasReviewer=await this.anotherReviewer(this.prisma,user.id);
    const pendingCount=canViewAll ? await this.prisma.hoursApprovalRequest.count({
      where:{status:'pending',expiresAt:{gt:new Date()}},
    }) : 0;
    return {canReview,canManage,canViewAll,canSubmit,hasReviewer,pendingCount,approvalRequired};
  }

  private async roster(db:Db, user:JwtUser) {
    if (!(await this.actor(db,user.id)).canManage) throw new ForbiddenException('Solo el superadministrador puede configurar el equipo.');
    const rows = await db.account.findMany({
      where:{deletedAt:null},orderBy:[{name:'asc'},{id:'asc'}],
      select:{id:true,name:true,email:true,hoursApprovalMember:{select:{mode:true}}},
    });
    const people=rows.map(({hoursApprovalMember,...person})=>({...person,mode:hoursApprovalMember?.mode ?? 'none'}));
    const version=createHash('sha256').update(JSON.stringify(people.map(p=>[p.id,p.mode]))).digest('hex');
    return {people,version};
  }

  people(user:JwtUser) { return this.roster(this.prisma,user); }

  async savePeople(user:JwtUser, input:ApprovalPeopleInput) {
    if (!input || !Array.isArray(input.reviewerIds) || !Array.isArray(input.observerIds) || !input.version) {
      throw new BadRequestException('Revisa el listado de personas.');
    }
    const {reviewerIds,observerIds}=input;
    const ids=[...reviewerIds,...observerIds];
    if (new Set(ids).size!==ids.length) throw new BadRequestException('Cada persona solo puede tener una función.');
    return this.prisma.$transaction(async tx=>{
      await this.lock(tx);
      const before=await this.roster(tx,user);
      if (before.version!==input.version) throw new ConflictException('El equipo cambió. Actualiza la lista antes de guardar.');
      const valid = new Set(before.people.map(p=>p.id));
      if (ids.some(id=>!valid.has(id))) throw new BadRequestException('Selecciona cuentas activas.');
      if (reviewerIds.length<2 && await tx.hoursApprovalRequest.findFirst({
        where:{status:'pending',expiresAt:{gt:new Date()},...(reviewerIds.length?{requesterId:reviewerIds[0]}:{})},
        select:{id:true},
      })) throw new ConflictException('Deja un aprobador distinto del autor para cada solicitud pendiente.');
      const data=[...reviewerIds.map(accountId=>({accountId,mode:'reviewer'})),
        ...observerIds.map(accountId=>({accountId,mode:'observer'}))];
      await tx.hoursApprovalMember.deleteMany({});
      if(data.length) await tx.hoursApprovalMember.createMany({data});
      await tx.accessControlAudit.create({data:{
        actorId:user.id,scopeType:'hours_approvals',scopeKey:'review_team',
        before:before.people.filter(p=>p.mode!=='none').map(p=>({accountId:p.id,mode:p.mode})),after:data,
      }});
      return this.roster(tx,user);
    });
  }

  async submit(taskTypeId:string,user:JwtUser,file:Express.Multer.File,confirmation:string,
               reviewId:string,options:HoursSchedule={},approvalMode:unknown='review') {
    const actor=await this.actor(this.prisma,user.id);
    if (typeof reviewId!=='string' || !/^\d{13}-[a-f0-9-]{36}$/.test(reviewId)) {
      throw new BadRequestException('Vuelve a validar el Excel antes de solicitar la aprobación.');
    }
    const deadline=hoursApprovalExpiresAt(reviewId);
    if (deadline<=Date.now()) throw unavailable();
    const {plan}=await this.hours.validateSubmission(taskTypeId,actor.user,file,confirmation,options);
    const copy=await this.reviews.download(reviewId,taskTypeId,actor.user,true);
    if (!copy.bytes.equals(file.buffer)) throw changed();
    const groups=this.hours.previewGroups(plan);
    const expiresAt=new Date(Math.min(deadline,plan.scheduleAt?Date.parse(plan.scheduleAt):Infinity));
    const direct=approvalMode==='direct';
    if (!direct && approvalMode!=='review') throw new BadRequestException('Invalid approval mode');
    const requestId=reviewId.slice(14);
    const save=async (tx:Db)=>{
      await this.lock(tx);
      const now=new Date();
      if (expiresAt<=now) throw unavailable();
      const policy=await tx.taskSubmissionPolicy.findUnique({where:{taskTypeId},select:{approvalRequired:true}});
      if (direct === (policy?.approvalRequired ?? true)) {
        throw new ConflictException('Cambió el requisito de aprobación. Actualiza la página y revisa el envío.');
      }
      await this.revalidate(tx,taskTypeId,user.id,plan.plans[0].type.updatedAt);
      if (!direct && !await this.anotherReviewer(tx,user.id)) {
        throw new ConflictException('No hay otro aprobador disponible. Pide al superadministrador que designe uno.');
      }
      const existing=await tx.hoursApprovalRequest.findFirst({
        where:{OR:[{reviewId},{fingerprint:plan.fingerprint,status:'pending',expiresAt:{gt:now}}]},
        select:{id:true},
      });
      if (existing) throw new ConflictException('Esta carga ya tiene una solicitud. Consúltala en la bandeja de horarios.');
      return tx.hoursApprovalRequest.create({
        data:{
          id:requestId,status:direct?'direct':'pending',taskTypeId,reviewId,filename:copy.name,requesterId:user.id,fingerprint:plan.fingerprint,
          scheduleAt:plan.scheduleAt?new Date(plan.scheduleAt):null,timeZone:plan.timeZone,expiresAt,
          simulation:plan.simulation,weekly:groups.some(g=>g.weekly),special:groups.some(g=>!g.weekly),
          brands:[...new Set(groups.map(g=>g.brand))],
          shops:new Set(groups.flatMap(g=>g.shops.map(s=>s.shopId))).size,
        },select:{id:true,createdAt:true,status:true,expiresAt:true},
      });
    };
    if (!direct) {
      const approval=await this.prisma.$transaction(save);
      return {approval,simulation:plan.simulation,scheduleAt:plan.scheduleAt,timeZone:plan.timeZone,tasks:[]};
    }
    // Persist the direct decision and its jobs atomically. No worker starts before the policy recheck commits.
    let directRow:Awaited<ReturnType<typeof save>> | undefined;
    const execution=await this.hours.dispatchValidated(plan,actor.user,requestId,async (tx,tasks)=>{
      directRow=await save(tx);
      await tx.hoursApprovalTask.createMany({
        data:tasks.map(t=>({requestId,taskId:t.id,weekly:t.weekly,brand:t.brand})),
      });
    });
    if (!directRow) throw changed();
    return {approval:directRow,...execution};
  }

  private async row(row:FullRow,actor:{user:{id:string};canReview:boolean},now:Date) {
    const {reviewId,fingerprint,requesterId,reviewerId,taskTypeId,_count,...safe}=row;
    const status=visibleStatus(row,now);
    const fileExpiresAt=new Date(hoursFileExpiresAt(reviewId));
    const fileAvailable=fileExpiresAt>now && await this.reviews.available(reviewId);
    return {...safe,status,fileExpiresAt,fileAvailable,taskCount:_count.tasks,canDecide:status==='pending' && actor.canReview && actor.user.id!==requesterId};
  }

  async list(user:JwtUser,filters:ApprovalFilters={}) {
    const actor=await this.actor(this.prisma,user.id);
    const {mine=false,status='all',search='',page=1}=filters;
    if (typeof search!=='string' || search.length>120 || !['all','pending','approved','rejected','expired','direct'].includes(status)
        || ![true,false,'true','false'].includes(mine) || !['string','number'].includes(typeof page)
        || !/^[1-9]\d{0,5}$/.test(String(page))) throw new BadRequestException('Filtros no válidos.');
    const now=new Date(), limit=20, term=search.trim();
    const where:Prisma.HoursApprovalRequestWhereInput={
      ...(!actor.canViewAll || mine===true || mine==='true'?{requesterId:user.id}:{}),
    };
    if (term) {
      // Restrict search to requests the caller can see, also for partial brand names.
      const ids=await this.prisma.$queryRaw<{id:string}[]>`
        SELECT id FROM hours_approval_request
        WHERE (${where.requesterId==null} OR requester_id=${user.id}::uuid)
          AND EXISTS (SELECT FROM unnest(brands) AS b WHERE strpos(lower(b),lower(${term}))>0)`;
      const contains={contains:term,mode:'insensitive' as const};
      where.OR=[{filename:contains},{requester:{name:contains}},{reviewer:{name:contains}},{id:{in:ids.map(r=>r.id)}}];
    }
    const conditions:Record<string,Prisma.HoursApprovalRequestWhereInput>={
      pending:{status:'pending',expiresAt:{gt:now}},expired:{status:'pending',expiresAt:{lte:now}},
      approved:{status:'approved'},rejected:{status:'rejected'},direct:{status:'direct'},
    };
    const count=(key:string)=>this.prisma.hoursApprovalRequest.count({where:{...where,...conditions[key]}});
    const [rows,pending,approved,rejected,expired,direct]=await this.prisma.$transaction([
      this.prisma.hoursApprovalRequest.findMany({where:{...where,...conditions[status]},include:includePeople,
        orderBy:[{createdAt:'desc'},{id:'desc'}],take:limit,skip:(Number(page)-1)*limit}),
      count('pending'),count('approved'),count('rejected'),count('expired'),count('direct'),
    ],{isolationLevel:'RepeatableRead'});
    const counts={pending,approved,rejected,expired,direct};
    return {data:await Promise.all(rows.map(row=>this.row(row,actor,now))),counts,page:Number(page),limit,
      total:status==='all'?pending+approved+rejected+expired+direct:counts[status as keyof typeof counts]};
  }

  private async loadPlan(row:HoursApprovalRequest,asOf?:Date) {
    const {user}=await this.actor(this.prisma,row.requesterId);
    const copy=await this.reviews.download(row.reviewId,row.taskTypeId,user,true);
    const file={originalname:copy.name,buffer:copy.bytes} as Express.Multer.File;
    const options=row.scheduleAt?{scheduleAt:row.scheduleAt.toISOString(),timeZone:row.timeZone!}:{};
    const plan=await this.hours.prepare(row.taskTypeId,user,file,options,asOf);
    if (plan.fingerprint!==row.fingerprint || plan.simulation!==row.simulation || plan.issues.length ||
        (!plan.live && !plan.simulation) || !plan.plans.length) throw changed();
    return {plan,user};
  }

  async download(user:JwtUser,id:string) {
    const actor=await this.actor(this.prisma,user.id);
    const row=await this.prisma.hoursApprovalRequest.findFirst({
      where:{id,...(actor.canViewAll?{}:{requesterId:user.id})},
      select:{reviewId:true,taskTypeId:true,requester:{select:{id:true,roles:true}}},
    });
    if (!row) throw new NotFoundException('Solicitud no disponible.');
    // Only the review linked to this visible request, and only if it belongs to its original author.
    return this.reviews.download(row.reviewId,row.taskTypeId,row.requester,true);
  }

  async detail(user:JwtUser,id:string) {
    const actor=await this.actor(this.prisma,user.id);
    const row=await this.prisma.hoursApprovalRequest.findFirst({
      where:{id,...(actor.canViewAll?{}:{requesterId:user.id})},include:includePeople,
    });
    if (!row) throw new NotFoundException('Solicitud no disponible.');
    const linked=await this.prisma.hoursApprovalTask.findMany({
      where:{requestId:id},select:{taskId:true,brand:true,weekly:true,task:{select:{status:true}}},
      orderBy:[{brand:'asc'},{weekly:'desc'}],
    });
    const tasks=linked.map(({taskId,task,...info})=>({...info,id:taskId,status:task.status}));
    const now=new Date();
    const base={...await this.row(row,actor,now),tasks};
    if (base.fileExpiresAt<=now) {
      return {...base,groups:[],skippedShops:[],warning:'The Excel copy expired after 15 days. The request history is still available.'};
    }
    try {
      // Expired requests still have status 'pending' in storage. Only historical views
      // can use the original date. Pending reviews and approvals use the real clock.
      const {plan}=await this.loadPlan(row,base.status==='pending'?undefined:row.createdAt);
      const groups = base.status === 'pending' ? await this.hours.previewWithCoverage(plan) : this.hours.previewGroups(plan);
      return {...base,groups,skippedShops:plan.skippedShops,warning:null};
    } catch {
      return {...base,groups:[],skippedShops:[],warning:base.status==='pending'
        ? 'No fue posible validar la copia original, las tiendas o el acceso del solicitante. Rechaza la solicitud y pide una carga nueva.'
        : 'La vista previa original ya no está disponible. Consulta el estado de la solicitud y las tareas.'};
    }
  }

  private async pending(user:JwtUser,id:string) {
    const actor=await this.actor(this.prisma,user.id);
    if(!actor.canReview) throw denied();
    const row=await this.prisma.hoursApprovalRequest.findUnique({where:{id}});
    if (!row) throw new NotFoundException('Solicitud no disponible.');
    if (row.requesterId===user.id) throw denied();
    if (visibleStatus(row,new Date())!=='pending') throw unavailable();
    return row;
  }

  private async revalidate(tx:Db,taskTypeId:string,requesterId:string,typeUpdatedAt?:Date) {
      // The author may have lost access while a large workbook was being prepared.
      const author=await tx.account.findFirst({where:{id:requesterId,deletedAt:null},select:accountFields});
      const type=await tx.taskType.findFirst({
        where:{id:taskTypeId,deletedAt:null,active:true,updatedAt:typeUpdatedAt},
        select:{id:true,sectionId:true,active:true,stepDefinitions:{select:{executionType:true,handler:{select:{name:true}}}}},
      });
      if (!author || !type || !isBusinessHoursPilot(type)) throw changed();
      // Read current overrides and section grants in this transaction, bypassing the usual 30s cache.
      const db=tx as PrismaService;
      const scope=await taskTypeScope(author,new PermissionAccessService(db),new SectionAccessService(db),true,tx);
      try { assertTaskInScope(scope,type); }
      catch (error) { if (error instanceof ForbiddenException) throw changed(); throw error; }
  }

  private async record(tx:Db,row:HoursApprovalRequest,user:JwtUser,status:'approved'|'rejected',comment:string|null,typeUpdatedAt?:Date) {
    await this.lock(tx);
    const actor=await this.actor(tx,user.id);
    if (!actor.canReview || row.requesterId===user.id) throw denied();
    if (status==='approved') {
      await this.revalidate(tx,row.taskTypeId,row.requesterId,typeUpdatedAt);
    }
    const now=new Date();
    const result=await tx.hoursApprovalRequest.updateMany({
      where:{id:row.id,requesterId:row.requesterId,reviewId:row.reviewId,fingerprint:row.fingerprint,
        status:'pending',reviewerId:null,expiresAt:{gt:now}},
      data:{status,comment,reviewerId:user.id,reviewedAt:now},
    });
    if (result.count!==1) throw unavailable();
  }

  async reject(user:JwtUser,id:string,comment?:unknown) {
    const row=await this.pending(user,id);
    const reason=normalizeComment(comment,true);
    await this.prisma.$transaction(tx=>this.record(tx,row,user,'rejected',reason));
    return {id,status:'rejected'};
  }

  async approve(user:JwtUser,id:string,comment?:unknown) {
    const row=await this.pending(user,id);
    const note=normalizeComment(comment,false);
    const current=await this.loadPlan(row).catch(e=>{
      if (e instanceof ForbiddenException || e instanceof NotFoundException || e instanceof BadRequestException) throw changed();
      throw e;
    });
    await this.hours.dispatchValidated(current.plan,current.user,row.id,async (tx,tasks)=>{
      await this.record(tx,row,user,'approved',note,current.plan.plans[0].type.updatedAt);
      await tx.hoursApprovalTask.createMany({
        data:tasks.map(t=>({requestId:id,taskId:t.id,weekly:t.weekly,brand:t.brand})),
      });
    });
    return {id,status:'approved'};
  }
}
