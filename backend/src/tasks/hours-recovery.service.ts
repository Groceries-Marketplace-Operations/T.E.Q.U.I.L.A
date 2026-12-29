import { ConflictException, ForbiddenException, Injectable, ServiceUnavailableException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { AccountRole, Prisma } from '@prisma/client';
import { randomUUID } from 'node:crypto';
import { mkdir, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { JwtUser } from '../auth/types/jwt-user.interface';
import { encrypt } from '../common/crypto.util';
import { PrismaService } from '../prisma/prisma.service';
import { BUSINESS_HOURS_HANDLER } from './business-hours';
import { HoursApprovalService } from './hours-approval.service';
import { assertNoLaterHours, hoursResult, pendingStores, waitingOnProvider, HoursProgress } from './hours-recovery';
import { expandPeriods, HoursGroup, todayInMexico } from './special-hours';
import type { WeeklyGroup } from './weekly-hours';
import { hoursFileExpiresAt } from './special-hours-review.service';
import { SpecialHoursService } from './special-hours.service';
import { TaskEngineService } from './task-engine.service';
import { TasksService } from './tasks.service';

type Detail=Awaited<ReturnType<TasksService['findOne']>>;
const invalid=()=>new ConflictException('El plan cambió o ya no está disponible. Revisa la tarea y el archivo original.');
const stale=()=>new ConflictException('La tarea cambió o el reintento ya está en curso. Actualiza la página.');

@Injectable()
export class HoursRecoveryService {
  constructor(private db:PrismaService, private config:ConfigService, private approvals:HoursApprovalService,
    private hours:SpecialHoursService, private tasks:TasksService, private engine:TaskEngineService) {}

  private async authorize(task:Detail,user:JwtUser) {
    if (task.createdById!==user.id && !user.roles.some(r=>r===AccountRole.super_admin || r===AccountRole.admin)) {
      throw new ForbiddenException('Solo el solicitante o un administrador autorizado puede reintentar esta tarea.');
    }
    await this.hours.context(task.taskTypeId,user);
    const link=await this.db.hoursApprovalTask.findUnique({where:{taskId:task.id},include:{request:true}});
    const req=link?.request;
    if (!link || !req || req.simulation || req.taskTypeId!==task.taskTypeId || req.requesterId!==task.createdById ||
        !(hoursFileExpiresAt(req.reviewId)>Date.now()) || req.scheduleAt && req.scheduleAt>new Date() ||
        !['approved','direct'].includes(req.status)) throw invalid();
    if (req.status==='direct') {
      const policy=await this.db.taskSubmissionPolicy.findUnique({where:{taskTypeId:task.taskTypeId}});
      if (policy?.approvalRequired!==false) throw new ForbiddenException('Se requiere una nueva solicitud con aprobación.');
    }
    return link;
  }

  async detail(task:Detail,user:JwtUser) {
    const [step]=task.stepInstances;
    if (task.stepInstances.length!==1 || step.stepDefinition.handler?.name!==BUSINESS_HOURS_HANDLER) return task;
    if (task.status==='in_progress') {
      const progress=(step.result as {hoursProgress?:HoursProgress}|null)?.hoursProgress;
      return progress ? {...task,hoursRetry:{...progress,canRetry:false}} : task;
    }
    const result=hoursResult(step.result);
    const targets=result && pendingStores(result);
    if (!result || !targets?.length || !['done','failed'].includes(task.status)) return task;
    let canRetry=false;
    try {await this.authorize(task,user); canRetry=!waitingOnProvider(targets);}
    catch { /* Reading an existing task never depends on the right to resubmit it. */ }
    return {...task,hoursRetry:{pending:targets.length,total:result.total,shopIds:targets.map(f=>f.shopId),
      round:0,nextRetryAt:null,canRetry}};
  }

  async retry(id:string,user:JwtUser) {
    const task=await this.tasks.findOne(id,{accountId:user.id,roles:user.roles,sectionId:user.sectionId});
    const [step]=task.stepInstances;
    if (task.stepInstances.length!==1 || step.stepDefinition.handler?.name!==BUSINESS_HOURS_HANDLER
        || !['done','failed'].includes(task.status) || step.status!==task.status || !task.brandId) throw stale();
    const result=hoursResult(step.result);
    if (!result || result.total!==task.taskShops.length) throw invalid();
    const targets=pendingStores(result);
    if (!targets.length) throw stale();
    if (waitingOnProvider(targets)) throw new ConflictException('DiDi solicitó una pausa. Espera a que termine antes de reintentar.');
    const {request,weekly}=await this.authorize(task,user);
    // Rebuild from the authenticated, time-limited original, never from client IDs or edited hours.
    const {plan}=await this.approvals.loadPlan(request,request.createdAt);
    const groups=plan.plans.filter(p=>p.weekly===weekly).flatMap<HoursGroup|WeeklyGroup>(p=>p.groups).filter(g=>g.brand.id===task.brandId);
    const group=groups[0];
    const original=new Map(task.taskShops.map(s=>[s.shop.id,s.shop]));
    if (!plan.live || plan.simulation || groups.length!==1 || group.shops.length!==original.size ||
        group.shops.some(s=>original.get(s.id)?.appShopId!==s.appShopId || original.get(s.id)?.shopId!==s.shopId)) throw invalid();
    const ids=new Set(targets.map(f=>f.shopId));
    const shops=group.shops.filter(s=>ids.has(s.shopId));
    if (shops.length!==ids.size || new Set(shops.map(s=>s.shopId)).size!==ids.size ||
        shops.some(s=>'periods' in s && expandPeriods(s.periods).some(p=>p.date<todayInMexico()))) throw invalid();

    const run={id:randomUUID(),actorId:user.id,requestedAt:new Date().toISOString(),shopIds:[...ids]};
    const progress={pending:ids.size,total:result.total,round:0,nextRetryAt:null,shopIds:run.shopIds};
    const dir=join(process.cwd(),'uploads','.special-hours');
    const path=join(dir,'horarios-'+task.id+'-'+run.id+'.enc');
    await mkdir(dir,{recursive:true});
    await writeFile(path,encrypt(JSON.stringify({...group,shops}),this.config.getOrThrow<string>('APP_SECRET_ENCRYPTION_KEY')),
      {flag:'wx',mode:0o600});
    const brandId=task.brandId;
    let queued=false;
    try {
      await this.db.$transaction(async tx=>{
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(732943001)`;
        await assertNoLaterHours(tx,{id:task.id,brandId,createdAt:task.createdAt},shops.map(s=>s.id));
        if ((await tx.task.updateMany({where:{id:task.id,updatedAt:task.updatedAt,status:task.status,deletedAt:null},
          data:{status:'in_progress'}})).count!==1) throw stale();
        if ((await tx.stepInstance.updateMany({where:{id:step.id,taskId:task.id,status:step.status,updatedAt:step.updatedAt},
          data:{status:'in_progress',startedAt:new Date(),completedAt:null,failureReason:null,
            result:{...result,hoursRecovery:run,hoursProgress:progress} as unknown as Prisma.InputJsonValue}})).count!==1) throw stale();
      },{timeout:4000});
      queued=true;
      await this.engine.enqueueHoursRetry(step.id,task.id,run.id);
      return {pending:ids.size};
    } catch(error) {
      if (!queued) {await unlink(path).catch(()=>undefined); throw error;}
      // A lost Redis acknowledgement can still mean a live worker. Remove the
      // one-use file first; never roll back a run already claimed by a worker.
      const removed=await unlink(path).then(()=>true,()=>false);
      if (removed) await this.db.$transaction(async tx=>{
        const restored=await tx.stepInstance.updateMany({where:{id:step.id,status:'in_progress',
          result:{path:['hoursRecovery','id'],equals:run.id}},data:{status:step.status,
          startedAt:step.startedAt,completedAt:step.completedAt,failureReason:step.failureReason,
          note:step.note,result:step.result as Prisma.InputJsonValue}});
        if (restored.count===1) await tx.task.updateMany({where:{id:task.id,status:'in_progress'},data:{status:task.status}});
      });
      throw new ServiceUnavailableException('No fue posible confirmar el inicio del reintento. Actualiza la tarea antes de continuar.');
    }
  }
}
