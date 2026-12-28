import { BadRequestException, ConflictException, ForbiddenException, Injectable, Logger, NotFoundException, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Prisma, ShopStatus, TaskStatus } from '@prisma/client';
import { createHash, createHmac, randomUUID } from 'node:crypto';
import { mkdir, readFile, readdir, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { JwtUser } from '../auth/types/jwt-user.interface';
import { decrypt, encrypt } from '../common/crypto.util';
import { PrismaService } from '../prisma/prisma.service';
import { TaskEngineService } from './task-engine.service';
import { TaskValidationService } from './task-validation.service';
import { TasksService } from './tasks.service';
import { groupHours, HoursBrand, resolveBrands, ScheduleTarget, todayInMexico } from './special-hours';
import { groupWeekly } from './weekly-hours';
import { BUSINESS_HOURS_HANDLER, parseBusinessHours, ScheduleRows } from './business-hours';
import { HoursSchedule, localHoursSimulation, readHoursSchedule, SIMULATED_HOURS_PREFIX } from './business-hours-schedule';
import { buildHoursTemplate, formatHoursExample } from './hours-template';
import { hoursBrandScope, hoursExampleBrandScope } from './hours-brand-scope';

const active = [ShopStatus.integrated, ShopStatus.online];
const shopFields = { id: true, shopId: true, appShopId: true, name: true, brandId: true } as const;
const targetKey = (app: string, code: string) => JSON.stringify([app,code]);
const expired = () => new ConflictException('The preview expired or the store data changed. Upload the file again.');

function taskUuid(signature: string, brandId: string) {
  // Retries of one confirmation must resolve to the same primary keys.
  const hash = createHash('sha256').update(signature + ':' + brandId).digest('hex');
  return [hash.slice(0,8), hash.slice(8,12), '4'+hash.slice(13,16), '8'+hash.slice(17,20), hash.slice(20,32)].join('-');
}

@Injectable()
export class SpecialHoursService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(SpecialHoursService.name);
  private simulationTimer?: NodeJS.Timeout;
  private checkingSchedule = false;

  constructor(
    private prisma: PrismaService,
    private validation: TaskValidationService,
    private tasks: TasksService,
    private engine: TaskEngineService,
    private config: ConfigService,
  ) {}

  private get simulation() {
    return localHoursSimulation(key => this.config.get<string>(key));
  }

  onModuleInit() {
    // In the isolated mirror, running the global scheduler would also wake up
    // unrelated copied tasks. Claim only simulated uploads for this handler.
    if (this.simulation) {
      this.simulationTimer = setInterval(() => void this.activateDueSimulations(), 15_000);
      this.simulationTimer.unref();
    }
  }

  onModuleDestroy() {
    clearInterval(this.simulationTimer);
  }

  async activateDueSimulations() {
    if (!this.simulation || this.checkingSchedule) return;
    this.checkingSchedule = true;
    try {
      const steps = await this.prisma.stepInstance.findMany({
        where: {
          status: 'pending',
          stepDefinition: { executionType: 'automatic', handler: { name: BUSINESS_HOURS_HANDLER } },
          task: {
            status: TaskStatus.scheduled, scheduledStart: { lte: new Date() }, deletedAt: null,
            taskType: { active: true, deletedAt: null },
            formValues: { some: { valor: { startsWith: SIMULATED_HOURS_PREFIX, endsWith: '.enc' } } },
          },
        },
        select: { id: true, taskId: true, stepDefinition: { select: { handlerId: true } } },
        orderBy: { task: { scheduledStart: 'asc' } }, take: 100,
      });
      for (const step of steps) {
        try {
          const handlerId = step.stepDefinition.handlerId;
          if (handlerId && await this.engine.activateStep(step.id, TaskStatus.scheduled)) {
            this.engine.emitAutoStep(step.id, handlerId, step.taskId);
          }
        } catch {
          this.logger.error('Could not activate local business hours simulation ' + step.taskId);
        }
      }
    } catch {
      this.logger.error('Could not check scheduled business hours simulations.');
    } finally {
      this.checkingSchedule = false;
    }
  }

  async context(taskTypeId: string, user: JwtUser) {
    const type = await this.validation.assertTaskTypeAccess(taskTypeId, user);
    const step = type.stepDefinitions[0];
    const brandField = type.formFields.find(f => f.tipo === 'select_brand');
    const fileField = type.formFields.find(f => f.tipo === 'file' && f.label === 'Excel File');
    if (type.stepDefinitions.length !== 1 || step.executionType !== 'automatic' ||
        step.handler?.name!==BUSINESS_HOURS_HANDLER || !brandField || !fileField || type.formFields.length !== 2) {
      throw new BadRequestException('This task does not support the business hours template.');
    }
    return {taskTypeId,type,fileField,brandField};
  }

  async template(taskTypeId:string,user:JwtUser) {
    await this.context(taskTypeId,user);
    return buildHoursTemplate();
  }

  // Examples are private snapshots installed outside the source tree. Resolve access
  // for each download so a change in brand ownership also changes access.
  private readonly examplesDir=join(process.cwd(),'uploads','.hours-examples');

  async examples(taskTypeId:string,user:JwtUser) {
    await this.context(taskTypeId,user);
    const files=await readdir(this.examplesDir).catch((e:NodeJS.ErrnoException)=>{
      if (e.code==='ENOENT') return [] as string[];
      throw e;
    });
    const items=files.flatMap(name=>{
      const match=/^(\d{1,24})-([a-z0-9-]{1,60})\.enc$/.exec(name);
      return match?[{brandId:match[1],key:match[2]}]:[];
    });
    if (!items.length) return [];
    const brands=await this.prisma.brand.findMany({
      where:{...hoursExampleBrandScope(user),brandId:{in:items.map(i=>i.brandId)}},
      select:{brandId:true, brandName:true, country:true},
    });
    return brands.flatMap(b=>items.filter(i=>i.brandId===b.brandId).map(i=>({
      ...i,label:b.brandName+' · '+b.country,
    }))).sort((a,b)=>a.label.localeCompare(b.label));
  }

  async example(taskTypeId:string,user:JwtUser,key:string) {
    const item=(await this.examples(taskTypeId,user)).find(i=>i.key===key);
    if (!item) throw new NotFoundException('Example unavailable for this brand.');
    const raw=await readFile(join(this.examplesDir,item.brandId+'-'+item.key+'.enc'),'utf8');
    const data=JSON.parse(decrypt(raw,this.config.getOrThrow<string>('APP_SECRET_ENCRYPTION_KEY')));
    if (data.brandId!==item.brandId || data.key!==item.key || typeof data.content!=='string') {
      throw new NotFoundException('Example unavailable for this brand.');
    }
    return formatHoursExample(Buffer.from(data.content,'base64'));
  }

  async prepare(taskTypeId:string,user:JwtUser,file:Express.Multer.File,options:HoursSchedule,asOf?:Date) {
    const entry=await this.context(taskTypeId,user);
    if (!file?.buffer || !/\.xlsx$/i.test(file.originalname)) throw new BadRequestException('Upload an Excel workbook with the .xlsx extension.');
    const {parts,issues,ignored,merchant}=await parseBusinessHours(file.buffer,todayInMexico(asOf));
    const {scheduleAt,timeZone,firstDate,issues:scheduleIssues}=readHoursSchedule(options,asOf?.getTime() ?? Date.now(),this.simulation);
    issues.unshift(...scheduleIssues);
    const plans=[];
    const skippedShops:{cell:string;shopId:string}[]=[];
    for (const part of parts) {
      const result=await this.resolveTargets(part);
      issues.push(...result.issues);
      if (firstDate && !('weekly' in part)) {
        const omitted = new Set(result.skipped.map(s=>s.shopId));
        for (const row of part.rows) {
          if (!omitted.has(row.shopId) && row.start < firstDate) {
            issues.push({cell:(row.merchant?'D':'F')+row.row, message:'This date is before the scheduled execution day.'});
          }
        }
      }
      skippedShops.push(...result.skipped);
      if (result.groups.length) plans.push({...entry,weekly:'weekly' in part,groups:result.groups});
    }
    skippedShops.sort((a,b)=>Number(a.cell.slice(1))-Number(b.cell.slice(1)));
    const simulation=this.simulation;
    const mirror=this.config.get('NODE_ENV')==='development' && this.config.get('BULK_HOURS_SIMULATION')==='true';
    const live=plans.length>0 && !mirror && plans.every(p=>this.config.get(
      p.weekly?'BULK_PERMANENT_HOURS_LIVE':'BULK_SPECIAL_HOURS_LIVE')==='true');
    const fingerprint = createHash('sha256').update(file.buffer).update(JSON.stringify([
      user.id,taskTypeId,live,simulation,scheduleAt,timeZone,skippedShops,plans.map(p=>[p.taskTypeId,p.weekly,p.type.updatedAt,p.type.stepDefinitions[0].id,
        p.fileField.id,p.brandField.id,p.groups]),
    ])).digest('hex');
    return {plans,issues,ignored,skippedShops,merchant,live,simulation,scheduleAt,timeZone,fingerprint};
  }

  private async resolveTargets(parsed:ScheduleRows) {
    const records = await this.prisma.brand.findMany({
      where:hoursBrandScope,
      select: { id:true, brandName:true, brandId:true, country:true, application:{select:{id:true,appId:true}} },
    });
    const brands: HoursBrand[] = records.flatMap(b => b.application ? [{ ...b, application:b.application }] : []);
    const all = resolveBrands<ScheduleTarget>({...parsed,rows:parsed.rows.filter(r=>r.shopId==='ALL')}, brands);
    const allIds = [...new Set(all.rows.map(r=>r.brand.id))];
    const ids = [...new Set(parsed.rows.filter(r=>r.shopId!=='ALL').map(r=>r.shopId))];
    const shops = allIds.length || ids.length ? await this.prisma.shop.findMany({
      where:{
        deletedAt:null, status:{in:active}, brandId:{in:brands.map(b=>b.id)},
        OR:[{brandId:{in:allIds}},{shopId:{in:ids}}],
      },
      select:shopFields, orderBy:[{brandId:'asc'},{shopId:'asc'}],
    }) : [];
    // Only genuinely absent IDs are warnings. Existing stores still need
    // an eligible status and a valid integration.
    const available=new Set(shops.map(shop=>shop.shopId));
    const missing=new Set(ids.filter(id=>!available.has(id)));
    if (missing.size) {
      const existing=await this.prisma.shop.findMany({
        where:{deletedAt:null,shopId:{in:[...missing]}},select:{shopId:true},
      });
      for (const shop of existing) missing.delete(shop.shopId);
    }
    const skipped=parsed.rows.filter(r=>missing.has(r.shopId)).map(r=>({
      cell:(r.merchant?'C':'D')+r.row, shopId:r.shopId,
    }));
    const keep=(r:ScheduleTarget)=>!missing.has(r.shopId);
    const resolved = 'weekly' in parsed
      ? {weekly:true as const,...resolveBrands({...parsed,rows:parsed.rows.filter(keep)},brands,shops)}
      : {weekly:false as const,...resolveBrands({...parsed,rows:parsed.rows.filter(keep)},brands,shops)};
    // Shop ID is the only store key in the workbook. Resolve the integration code internally.
    // Reject duplicate store codes within the same application, even across brands.
    const apps = [...new Set(resolved.rows.map(r=>r.brand.application.id))];
    const codes = [...new Set(shops.map(s=>s.appShopId))];
    const candidates = apps.length && codes.length ? await this.prisma.shop.findMany({
      where:{deletedAt:null, brand:{deletedAt:null,applicationId:{in:apps}}, appShopId:{in:codes}},
      select:{id:true,appShopId:true,brand:{select:{applicationId:true}}},
    }) : [];
    const seen = new Map<string,string>();
    const ambiguous = new Set<string>();
    for (const shop of candidates) {
      const key = targetKey(shop.brand.applicationId!,shop.appShopId);
      const other = seen.get(key);
      if (other) { ambiguous.add(other); ambiguous.add(shop.id); }
      seen.set(key,shop.id);
    }
    const result=resolved.weekly ? groupWeekly(resolved,shops,ambiguous) : groupHours(resolved,shops,ambiguous);
    return {...result,skipped};
  }

  private sign(fingerprint: string, nonce: string) {
    return createHmac('sha256', this.config.getOrThrow<string>('JWT_SECRET'))
      .update('business-hours/v3/' + nonce + '/' + fingerprint).digest('hex');
  }

  previewGroups(plan: Awaited<ReturnType<SpecialHoursService['prepare']>>) {
    const groups=plan.plans.flatMap(p=>p.groups.map(g=>({...g,weekly:p.weekly})));
    return groups.map(({brand,shops,weekly})=>({
        weekly,brand:brand.brandName, brandId:brand.brandId, country:brand.country,
        shops:shops.map(shop=>({
          name:shop.name, shopId:shop.shopId,
          ...('week' in shop?{week:shop.week,periods:[]}:{periods:shop.periods}),
        })),
      }));
  }

  // Read-only hint for the preview and reviewer. Keep it outside prepare(),
  // the signed fingerprint, validation, and the jobs sent to the workers.
  async previewWithCoverage(plan: Awaited<ReturnType<SpecialHoursService['prepare']>>) {
    const groups = this.previewGroups(plan);
    type Coverage = { total: number; confirmed: number; pending: number; lastReadAt: Date | null };
    const byBrand = new Map<string, Coverage>();
    if (!plan.issues.length && groups.length) {
      // Weekly and special rows can target the same store. Count it once,
      // using only the exact authorized identifiers resolved from this file.
      const targets = new Map<string, Record<string, string>>();
      for (const part of plan.plans) {
        for (const { brand, shops } of part.groups) {
          for (const shop of shops) {
            targets.set(shop.id, {
              id: shop.id, shop: shop.shopId, code: shop.appShopId, brand: brand.id,
              remote: brand.brandId, app: brand.application.id, client: brand.application.appId,
            });
          }
        }
      }
      try {
        const rows = await this.prisma.$queryRaw<Array<Omit<Coverage, 'pending'> & { remote: string }>>`
          SELECT r.remote, COUNT(*)::int AS total, MAX(h.checked_at) AS "lastReadAt",
            COUNT(*) FILTER (WHERE h.reason = 'confirmed'
              AND h.confirmed_at >= CURRENT_TIMESTAMP - INTERVAL '24 hours')::int AS confirmed
          FROM jsonb_to_recordset(${JSON.stringify([...targets.values()])}::jsonb)
            AS r(id uuid, shop text, code text, brand uuid, remote text, app uuid, client text)
          LEFT JOIN store_fetch_check h ON h.shop_uuid = r.id AND h.shop_id = r.shop
            AND h.app_shop_id = r.code AND h.brand_id = r.brand AND h.remote_brand = r.remote
            AND h.application_id = r.app AND h.remote_app = r.client
          GROUP BY r.remote
        `;
        for (const { remote, total, confirmed, lastReadAt } of rows) {
          byBrand.set(remote, { total, confirmed, pending: total - confirmed, lastReadAt });
        }
      } catch {
        // An unavailable observation table must never block a valid request.
        byBrand.clear();
      }
    }
    return groups.map(group => ({ ...group, coverage: byBrand.get(group.brandId) ?? null }));
  }

  async preview(taskTypeId: string, user: JwtUser, file: Express.Multer.File, options: HoursSchedule = {}) {
    const plan = await this.prepare(taskTypeId,user,file,options);
    const groups=plan.plans.flatMap(p=>p.groups.map(g=>({...g,weekly:p.weekly})));
    const nonce = Date.now() + '-' + randomUUID();
    return {
      live:plan.live, weekly:plan.plans.some(p=>p.weekly), special:plan.plans.some(p=>!p.weekly),
      simulation:plan.simulation, scheduleAt:plan.scheduleAt, timeZone:plan.timeZone,
      merchant:plan.merchant, ignored:plan.ignored, skippedShops:plan.skippedShops, errors:plan.issues.length, issues:plan.issues.slice(0,100),
      confirmation: !plan.issues.length && groups.length && (plan.live || plan.simulation) ? nonce + '.' + this.sign(plan.fingerprint, nonce) : null,
      groups:await this.previewWithCoverage(plan),
    };
  }

  async validateSubmission(taskTypeId: string, user: JwtUser, file: Express.Multer.File, confirmation: string, options: HoursSchedule = {}) {
    if (!this.simulation && this.config.get('BULK_SPECIAL_HOURS_LIVE')!=='true' && this.config.get('BULK_PERMANENT_HOURS_LIVE')!=='true') {
      throw new ForbiddenException('Preview only. No changes were sent to DiDi.');
    }
    if (typeof confirmation !== 'string' || !/^\d{13}-[a-f0-9-]{36}\.[a-f0-9]{64}$/.test(confirmation)) throw expired();
    const [nonce, signature] = confirmation.split('.');
    const age = Date.now() - Number(nonce.slice(0,13));
    if (age < 0 || age > 15*60_000) throw expired();
    const plan = await this.prepare(taskTypeId,user,file,options);
    if ((!plan.live && !plan.simulation) || plan.issues.length || !plan.plans.length || signature !== this.sign(plan.fingerprint,nonce)) throw expired();

    return { plan, signature };
  }

  // Record the decision and link every task in the same transaction as creation.
  async dispatchValidated(
    plan: Awaited<ReturnType<SpecialHoursService['prepare']>>,
    user: JwtUser,
    requestId: string,
    record: (tx: Prisma.TransactionClient, tasks: Array<{id:string;brand:string;weekly:boolean}>) => Promise<void>,
  ) {
    const { simulation, scheduleAt, timeZone } = plan;
    if ((!plan.live && !simulation) || plan.issues.length || !plan.plans.length || !record) throw expired();
    const jobs=plan.plans.flatMap(context=>context.groups.map(group=>{
      const id=taskUuid(requestId,context.taskTypeId+':'+(context.weekly?'weekly':'special')+':'+group.brand.id);
      return {id,group,context,filename:(simulation?SIMULATED_HOURS_PREFIX:'horarios-')+id+'.enc'};
    }));
    const prior = await this.prisma.task.count({where:{id:{in:jobs.map(j=>j.id)},createdById:user.id}});
    if (prior) throw new ConflictException('You already confirmed this upload. Check the existing tasks.');
    const dir = join(process.cwd(),'uploads','.special-hours');
    const secret = this.config.getOrThrow<string>('APP_SECRET_ENCRYPTION_KEY');
    await mkdir(dir,{recursive:true});
    const createdFiles: string[] = [];
    let created;
    try {
      for (const job of jobs) {
        const path = join(dir,job.filename);
        const payload={...job.group, ...(simulation && {simulation}), ...(scheduleAt && {scheduleAt,timeZone})};
        await writeFile(path, encrypt(JSON.stringify(payload),secret), {flag:'wx',mode:0o600});
        createdFiles.push(path);
      }
      created = await this.prisma.$transaction(async tx => {
        // Serialize only the short creation transactions. Do not hold a lock while calling DiDi.
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(732943001)`;
        if (scheduleAt && Date.parse(scheduleAt) <= Date.now()) throw expired();
        const activeTask = await tx.taskShop.findFirst({
          where:{
            shopId:{in:[...new Set(jobs.flatMap(j=>j.group.shops.map(s=>s.id)))]},
            task:{deletedAt:null, status:{notIn:['failed','done']},formValues:{some:{valor:{startsWith:'horarios-',endsWith:'.enc'}}}},
          },select:{taskId:true},
        });
        if (activeTask) throw new ConflictException('Another schedule is running for one of these stores. Wait for it to finish.');
        const results = [];
        for (const {id,group,filename,context} of jobs) {
          const {created, onboarding} = await this.tasks.persistTask(tx,context.type,{
            taskTypeId:context.taskTypeId,
            scheduledStart:scheduleAt ?? undefined,
            formValues:[
              {formFieldId:context.brandField.id,brandId:group.brand.id},
              {formFieldId:context.fileField.id,value:filename},
            ],
          },user.id,group.brand.id,group.shops.map(s=>s.id),id);
          results.push({id:created.id,weekly:context.weekly,brand:group.brand.brandName, scheduled:!!scheduleAt, blocked:onboarding.blockedByBrand});
        }
        await record(tx,results);
        return results;
      }, {timeout:30000});
    } catch (error) {
      await Promise.all(createdFiles.map(path=>unlink(path).catch(()=>undefined)));
      if (['EEXIST','P2002'].includes((error as NodeJS.ErrnoException).code ?? '')) {
        throw new ConflictException('This upload is already running. Check your tasks.');
      }
      throw error;
    }
    // Do not start a single integration until the entire file is committed.
    const tasks = [];
    for (const task of created) {
      let activationFailed = false;
      if (!task.blocked && !task.scheduled) {
        try { await this.engine.advanceTask(task.id); }
        catch { activationFailed = true; }
      }
      tasks.push({...task,activationFailed});
    }
    return { tasks, simulation, scheduleAt, timeZone };
  }
}
