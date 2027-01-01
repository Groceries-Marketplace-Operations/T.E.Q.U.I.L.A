import 'reflect-metadata';
import { strict as assert } from 'node:assert';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, readdir, rm, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import * as ExcelJS from 'exceljs';
import type { JwtUser } from '../src/auth/types/jwt-user.interface';
import { encrypt } from '../src/common/crypto.util';
import { HandlerProcessor } from '../src/queue/handler.processor';
import '../src/queue/handlers/schedule-update-dates.handler';
import '../src/queue/handlers/schedule-update-permanent.handler';
import { HoursReviewService } from '../src/tasks/special-hours-review.service';
import { reserveScheduledUploads, restoreScheduledHours } from '../src/tasks/scheduled-uploads';
import { TaskValidationService } from '../src/tasks/task-validation.service';
import { TasksService } from '../src/tasks/tasks.service';

const owner = { id: 'test-owner', roles: [], email: 'owner@example.test' } as unknown as JwtUser;
const key = 'ac'.repeat(32);
const config = {getOrThrow: () => key, get: () => key};
const fields = [{id:'file', tipo:'file', required:true, label:'Excel File', multiple:false}];
const source = {createdById:owner.id, taskTypeId:'type'};
const path = (name: string) => join(process.cwd(), 'uploads', 'temp', name);
const request = (value: string) => ({
  taskTypeId: 'type', scheduledStart: new Date(Date.now() - 1000).toISOString(),
  formValues: [{formFieldId:'file', value}],
});

async function isolated(run: (reviews: HoursReviewService) => Promise<void>) {
  const cwd = process.cwd(), root = await mkdtemp(join(tmpdir(),'scheduled-files-'));
  const fetch = globalThis.fetch;
  try {
    process.chdir(root);
    await mkdir(path(''), {recursive:true});
    globalThis.fetch = async () => { throw new Error('Unexpected external request'); };
    await run(new HoursReviewService(config as never));
  } finally {
    globalThis.fetch = fetch;
    process.chdir(cwd);
    await rm(root,{recursive:true,force:true});
  }
}

for (const weekly of [true,false]) {
  const handlerName = weekly ? 'schedule_update_permanent' : 'schedule_update_dates';
  test(handlerName + ' restores the exact validated input before any API call, never a stale job', async () => {
    await isolated(async reviews => {
      const book = new ExcelJS.Workbook(), sheet = book.addWorksheet('Stores');
      sheet.addRow(weekly ? ['Shop ID','Monday','Tuesday','Wednesday','Thursday','Friday','Saturday','Sunday']
        : ['Shop ID','Date 1','Schedule 1']);
      sheet.addRow(weekly ? ['007','CLOSED','CLOSED','CLOSED','00:00-00:01','CLOSED','CLOSED','CLOSED']
        : ['007','2031-01-04','08:00-16:00']);
      const bytes = Buffer.from(await book.xlsx.writeBuffer());
      const name = randomUUID()+'.xlsx';
      await writeFile(path(name),bytes);
      const definition = {id:'type', active:true, schedulable:true, formFields:fields,
        stepDefinitions:[{id:'step', handler:{name:handlerName}, executionType:'automatic'}]};
      let workingFile = '';
      const taskId = randomUUID();
      let active = true;
      const db = {
        taskSubmissionPolicy:{findMany: async () => []},
        taskType:{findUnique:async () => definition},
        $transaction:async (fn:(tx:unknown)=>unknown) => fn({
          task:{create:async () => ({id:taskId})}, stepInstance:{createMany:async () => undefined},
          formValue:{createMany:async ({data}:{data:{valor:string}[]}) => { workingFile = data[0].valor; }},
        }),
        stepInstance:{findFirst:async () => active ? {task:{...source,scheduledStart:new Date()}} : null},
        task:{findUnique:async () => ({
          id:taskId, ...source, formValues:[{valor:workingFile,formField:fields[0]}],taskShops:[],
          brand:{id:'brand',application:{appId:'example',appSecret:encrypt('secret',key)}},
        })},
        brandMenuCategory:{findMany:async () => []},
      };
      const access = {can:async()=>true};
      const validation = new TaskValidationService(db as never,{} as never,access as never,reviews);
      const upload = await validation.validateUpload('type','file',
        {originalname:'Hours.xlsx',filename:name,path:path(name)} as Express.Multer.File,owner);
      assert.ok('tempPath' in upload, upload.summary);
      const service = new TasksService(db as never,{} as never,validation,{} as never,undefined,reviews);
      await service.create(request(upload.tempPath),owner);
      assert.notEqual(workingFile,upload.tempPath);
      assert.deepEqual(await readFile(path(workingFile)),bytes);
      await rm(path(''),{recursive:true,force:true});
      const sent: Record<string,unknown>[] = [];
      globalThis.fetch = async (url,init) => {
        const route = new URL(String(url)).pathname;
        if (route === '/v1/auth/authtoken/refresh') return Response.json({errno:0,data:{refresh_token:'mock'}});
        if (route === '/v1/auth/authtoken/get') return Response.json({errno:0,data:{auth_token:'mock'}});
        assert.equal(route,'/v1/shop/shop/update');
        sent.push(JSON.parse(String(init?.body)));
        return Response.json({errno:0});
      };
      const outcomes: {status:string;note:string}[] = [];
      const engine = {runAutomaticHandlerUnderFence:async (_s:string,_t:string,run:()=>Promise<typeof outcomes[number]>)=>{
        outcomes.push(await run());return true;
      }};
      const worker = new HandlerProcessor(engine as never,db as never,config as never,
        {} as never,{} as never,{} as never,reviews);
      const run = () => worker.process({attemptsMade:0,attemptsStarted:1,opts:{attempts:1},
        data:{taskId,stepInstanceId:'step',handlerName}} as never);
      await run();
      assert.equal(outcomes[0].status,'completed');
      assert.match(outcomes[0].note,/Recovered the exact/);
      assert.equal(sent.length,1);
      assert.equal(sent[0].app_shop_id,'007');
      if (weekly) assert.deepEqual(sent[0].biz_day_time,[{bizDay:[4],bizTime:[{begin:'00:00',end:'00:01'}]}]);
      else assert.equal((sent[0].biz_holiday_time as unknown[]).length,1);
      active = false;
      await run();
      assert.equal(outcomes.length,1);
      assert.equal(sent.length,1);
      assert.deepEqual(await readdir(path('')),[]);
    });
  });
}

test('a shared upload gets isolated working copies, including non-hours and pre-rollout inputs', async () => {
  await isolated(async reviews => {
    const name = randomUUID()+'.xlsx';
    await writeFile(path(name),'validated');
    const create = (hours:boolean) => reserveScheduledUploads(request(name),fields,hours,owner.id,reviews);
    const [a,b] = await Promise.all([create(true),create(false)]);
    const first = a.formValues![0].value!, second = b.formValues![0].value!;
    assert.notEqual(first,second);
    assert.match(second,/^[a-f0-9-]+\.xlsx$/);
    assert.equal(await restoreScheduledHours(first,source,true,reviews),false);
    await unlink(path(first));
    assert.equal(await readFile(path(second),'utf8'),'validated');
    assert.equal(await readFile(path(name),'utf8'),'validated');
    await assert.rejects(restoreScheduledHours(first,source,true,reviews),/missing/);
    for (const value of [second,'../'+name,'missing.xlsx',randomUUID()+'.xlsx']) {
      await assert.rejects(reserveScheduledUploads(request(value),fields,false,owner.id),/invalid/);
    }
    await assert.rejects(reserveScheduledUploads({...request(second),scheduledStart:undefined},fields,false,owner.id),/invalid/);
  });
});

test('no cross-owner, cross-type, damaged, expired or replayed workbook is recovered', async () => {
  await isolated(async reviews => {
    const bytes = Buffer.from('confirmed original');
    const id = await reviews.save('type',owner,'Weekly','hours.xlsx',bytes);
    const name = id+'.xlsx';
    await writeFile(path(name),bytes);
    await assert.rejects(reserveScheduledUploads(request(name),fields,true,'peer',reviews),/unavailable/);
    const task = await reserveScheduledUploads(request(name),fields,true,owner.id,reviews);
    const file = task.formValues![0].value!;
    await writeFile(path(file),'other file');
    await assert.rejects(restoreScheduledHours(file,source,true,reviews),/invalid/);
    await unlink(path(file));
    await assert.rejects(restoreScheduledHours(file,source,false,reviews),/replay/);
    await assert.rejects(restoreScheduledHours(file,{...source,createdById:'peer'},true,reviews),/unavailable/);
    await assert.rejects(restoreScheduledHours(file,{...source,taskTypeId:'other'},true,reviews),/unavailable/);
    const now = Date.now;
    try {
      Date.now = () => Number(id.slice(0,13)) + 15*86400000;
      await assert.rejects(restoreScheduledHours(file,source,true,reviews),/expired/);
    } finally { Date.now = now; }
    await assert.rejects(readFile(path(file)),{code:'ENOENT'});
  });
});
