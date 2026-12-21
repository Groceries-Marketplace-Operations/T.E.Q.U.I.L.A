import { dispatchWithTestApproval } from './helpers/hours-approval';
import { strict as assert } from 'node:assert';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import * as ExcelJS from 'exceljs';
import { decrypt } from '../src/common/crypto.util';
import { runSpecialHours } from '../src/queue/handlers/special-hours';
import { BUSINESS_HOURS_HANDLER, HOURS_HEADERS } from '../src/tasks/business-hours';
import { localHoursSimulation, readHoursSchedule } from '../src/tasks/business-hours-schedule';
import { SpecialHoursService } from '../src/tasks/special-hours.service';

const timeZone = 'America/Mexico_City';
const day = 86_400_000;
const iso = (days: number) => new Date(Date.now() + days * day).toISOString();
const specialDate = iso(10).slice(0, 10);
const brand = {id:'brand', brandName:'Test Store', brandId:'1000000000000000001', country:'MX',
  application:{id:'demo-app', appId:'2000000000000000001'}};
const shop = {id:'shop', brandId:brand.id, name:'Example', shopId:'5700000000000000001',
  appShopId:'example', brand:{applicationId:brand.application.id}};
const simulationConfig = {
  BULK_HOURS_SIMULATION:'true', SCHEDULED_JOBS_ENABLED:'false', NODE_ENV:'development',
  BULK_PERMANENT_HOURS_LIVE:'false', BULK_SPECIAL_HOURS_LIVE:'false', APP_SECRET_ENCRYPTION_KEY:'ab'.repeat(32),
};
const user = {id:'user', roles:[]} as never;

async function file(mixed = true) {
  const book = new ExcelJS.Workbook();
  const sheet = book.addWorksheet('Hours');
  sheet.getRow(7).values = [null,...HOURS_HEADERS];
  sheet.getRow(8).values = [null,null,null,shop.shopId,null,'Monday','Sunday','08:00-12:00','14:00-19:00'];
  if (mixed) sheet.getRow(9).values = [null,null,null,shop.shopId,null,specialDate,null,'Closed'];
  return {originalname:'Example.xlsx', buffer:Buffer.from(await book.xlsx.writeBuffer())} as Express.Multer.File;
}

function fixture(config: Record<string,string> = {...simulationConfig}) {
  const created: {id:string;filename:string;scheduledStart?:string}[] = [];
  const started: string[] = [];
  const emitted: string[] = [];
  const queries: any[] = [];
  const type = {assertTaskTypeAccess:async()=>({
    stepDefinitions:[{id:'step',executionType:'automatic',handler:{name:BUSINESS_HOURS_HANDLER}}],
    formFields:[{id:'brand',tipo:'select_brand'},{id:'file',tipo:'file',label:'Excel File'}],
  })};
  const db = {
    brand:{findMany:async()=>[brand]}, shop:{findMany:async()=>[shop]}, task:{count:async()=>0},
    $transaction:async(fn:any)=>fn({$executeRaw:async()=>1,taskShop:{findFirst:async()=>null}}),
    stepInstance:{findMany:async(query:any)=>{
      queries.push(query);
      return ['pending','claimed'].map(id=>({id,taskId:'task-'+id,stepDefinition:{handlerId:'pilot-handler'}}));
    }},
  };
  const persist = {persistTask:async(_tx:unknown,_type:unknown,dto:any,_user:string,_brand:string,_shops:string[],id:string)=>{
    created.push({id,filename:dto.formValues[1].value,scheduledStart:dto.scheduledStart});
    return {created:{id},onboarding:{blockedByBrand:false}};
  }};
  const engine = {
    advanceTask:async(id:string)=>started.push(id),
    activateStep:async(id:string,status:string)=>{assert.equal(status,'scheduled');return id==='pending';},
    emitAutoStep:(step:string,handler:string,task:string)=>emitted.push([step,handler,task].join(':')),
  };
  const settings = {get:(key:string)=>config[key],getOrThrow:()=>simulationConfig.APP_SECRET_ENCRYPTION_KEY};
  const service = new SpecialHoursService(db as never,type as never,persist as never,engine as never,settings as never);
  return {service,created,started,emitted,queries};
}

test('schedule requires an unambiguous UTC instant and a time zone, and respects the local date',()=>{
  const now = Date.parse('2028-01-01T00:00:00Z');
  const scheduleAt = '2028-01-02T05:30:00Z';
  assert.deepEqual(readHoursSchedule({},now),{scheduleAt:null,timeZone:null,firstDate:null,issues:[]});
  assert.equal(readHoursSchedule({scheduleAt,timeZone},now).firstDate,'2028-01-01');
  assert.equal(readHoursSchedule({scheduleAt,timeZone:'America/Bogota'},now).firstDate,'2028-01-02');
  assert.equal(readHoursSchedule({scheduleAt:'2028-01-02T05:56:00Z',timeZone},now).firstDate,'2028-01-02');
  assert.equal(readHoursSchedule({scheduleAt:'2028-01-02T05:55:00Z',timeZone},now).firstDate,'2028-01-01');
  assert.equal(readHoursSchedule({scheduleAt:'2028-01-02T05:56:00Z',timeZone},now,true).firstDate,'2028-01-01');
  for (const invalid of [
    {scheduleAt:'2029-01-01T00:00:00Z',timeZone},
    {scheduleAt}, {timeZone}, {scheduleAt,timeZone:'Somewhere/Invalid'}, {scheduleAt:'2028-01-02T05:30',timeZone},
    {scheduleAt:'2028-02-30T00:00:00Z',timeZone}, {scheduleAt:'2028-01-01T00:00:00Z',timeZone},
  ]) assert.equal(readHoursSchedule(invalid,now).issues[0]?.cell,'Schedule');
});

test('preview rejects past execution and dates before the requested day, and binds the confirmation to time and zone',async()=>{
  const {service,created} = fixture();
  const upload = await file();
  for (const [offset,cell] of [[-1,'Schedule'],[12,'F9']] as const) {
    const preview = await service.preview('pilot',user,upload,{scheduleAt:iso(offset),timeZone});
    assert.equal(preview.confirmation,null);
    assert.equal(preview.issues[0].cell,cell);
  }
  const options = {scheduleAt:iso(2),timeZone};
  const preview = await service.preview('pilot',user,upload,options);
  assert.equal(preview.scheduleAt,options.scheduleAt);
  assert.equal(preview.timeZone,timeZone);
  assert.ok(preview.simulation && !preview.live && preview.confirmation);
  for (const changed of [{},{...options,timeZone:'America/Bogota'},{...options,scheduleAt:iso(3)}]) {
    await assert.rejects(dispatchWithTestApproval(service,'pilot',user,upload,preview.confirmation,changed),/expired/);
  }
  assert.deepEqual(created,[]);
});

test('local poller targets only due simulated pilot jobs and dispatches only a successfully claimed step',async()=>{
  const {service,queries,emitted} = fixture();
  await Promise.all([service.activateDueSimulations(),service.activateDueSimulations()]);
  assert.equal(queries.length,1);
  const {task,stepDefinition} = queries[0].where;
  assert.equal(task.status,'scheduled');
  assert.ok(task.scheduledStart.lte <= new Date());
  assert.equal(task.formValues.some.valor.startsWith,'horarios-sim-');
  assert.equal(stepDefinition.handler.name,BUSINESS_HOURS_HANDLER);
  assert.deepEqual(emitted,['pending:pilot-handler:task-pending']);
  for (const change of [
    {NODE_ENV:'production'}, {BULK_PERMANENT_HOURS_LIVE:'true'}, {BULK_SPECIAL_HOURS_LIVE:'true'},
    {SCHEDULED_JOBS_ENABLED:'true'}, {BULK_HOURS_SIMULATION:'false'},
  ]) {
    const config:Record<string,string> = {...simulationConfig,...change};
    assert.equal(localHoursSimulation(key=>config[key]),false);
    const disabled = fixture(config);
    await disabled.service.activateDueSimulations();
    assert.deepEqual(disabled.queries,[]);
  }
});

test('scheduled simulations preserve both jobs, run only when due, and never read secrets or send requests',async()=>{
  const cwd = process.cwd(), dir = await mkdtemp(join(tmpdir(),'hours-simulation-'));
  const env = process.env, now = Date.now, fetch = global.fetch;
  const notes:string[] = [];
  let remoteAccess = 0;
  try {
    process.chdir(dir);
    process.env = {...env,...simulationConfig};
    global.fetch = async()=>{remoteAccess++;throw new Error('No remote requests');};
    const {service,created,started} = fixture();
    const upload = await file();
    const options = {scheduleAt:iso(2),timeZone};
    const {confirmation} = await service.preview('pilot',user,upload,options);
    const saved = await dispatchWithTestApproval(service,'pilot',user,upload,confirmation!,options);
    assert.ok(saved.simulation && saved.tasks.every(t=>t.scheduled && !t.activationFailed));
    assert.deepEqual(saved.tasks.map(t=>t.weekly),[true,false]);
    assert.deepEqual(started,[]);
    assert.equal(created.length,2);
    for (const job of created) {
      assert.equal(job.scheduledStart,options.scheduleAt);
      assert.equal(job.filename,'horarios-sim-'+job.id+'.enc');
      const ctx = {
        taskId:job.id, hoursScopeValid:true, targetShops:[shop], addNote:(s:string)=>notes.push(s),
        brand:{...brand,application:{...brand.application,get appSecret(){remoteAccess++;throw new Error('No credentials');}}},
      } as never;
      Date.now = now;
      await assert.rejects(runSpecialHours(ctx,job.filename),/has not arrived/);
      Date.now = () => Date.parse(options.scheduleAt);
      process.env.BULK_PERMANENT_HOURS_LIVE='true';
      await assert.rejects(runSpecialHours(ctx,job.filename),/does not match/);
      process.env.BULK_PERMANENT_HOURS_LIVE='false';
      const result = await runSpecialHours(ctx,job.filename);
      assert.equal(result.simulated,1);
      assert.equal(result.success,0);
      await assert.rejects(runSpecialHours(ctx,job.filename),/Could not open/);
    }
    assert.equal(remoteAccess,0);
    assert.equal(notes.filter(n=>n.includes('No changes were sent')).length,2);
    Date.now = now;
    const weekly = await file(false);
    const immediate = await service.preview('pilot',user,weekly);
    await dispatchWithTestApproval(service,'pilot',user,weekly,immediate.confirmation!);
    assert.deepEqual(started,[created[2].id]);
  } finally {
    Date.now = now;
    global.fetch = fetch;
    process.env = env;
    process.chdir(cwd);
    await rm(dir,{force:true,recursive:true});
  }
});

test('live weekly pilot uses the standard scheduled task path without starting or contacting a store at confirmation',async()=>{
  const cwd = process.cwd(), dir = await mkdtemp(join(tmpdir(),'hours-scheduled-'));
  try {
    process.chdir(dir);
    const {service,created,started} = fixture({BULK_PERMANENT_HOURS_LIVE:'true'});
    const options = {scheduleAt:iso(2),timeZone};
    const upload = await file(false);
    const preview = await service.preview('pilot',user,upload,options);
    assert.ok(preview.live && !preview.simulation && preview.confirmation);
    const saved = await dispatchWithTestApproval(service,'pilot',user,upload,preview.confirmation,options);
    assert.equal(saved.tasks.length,1);
    assert.ok(saved.tasks[0].scheduled);
    assert.deepEqual(started,[]);
    assert.equal(created[0].filename,'horarios-'+created[0].id+'.enc');
    const path = join(dir,'uploads','.special-hours',created[0].filename);
    const data = JSON.parse(decrypt(await readFile(path,'utf8'),simulationConfig.APP_SECRET_ENCRYPTION_KEY));
    assert.equal(data.scheduleAt,options.scheduleAt);
    assert.equal(data.timeZone,timeZone);
    assert.equal(data.simulation,undefined);
  } finally {
    process.chdir(cwd);
    await rm(dir,{force:true,recursive:true});
  }
});
