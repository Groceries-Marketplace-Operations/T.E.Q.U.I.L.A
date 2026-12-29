import 'reflect-metadata';
import { strict as assert } from 'node:assert';
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdtemp, readFile, readdir, rm, unlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { ConflictException, ForbiddenException, ServiceUnavailableException } from '@nestjs/common';
import type { JwtUser } from '../src/auth/types/jwt-user.interface';
import { decrypt, encrypt } from '../src/common/crypto.util';
import { HandlerProcessor } from '../src/queue/handler.processor';
import '../src/queue/handlers/schedule-update-business-hours.handler';
import { BUSINESS_HOURS_HANDLER } from '../src/tasks/business-hours';
import {
  hoursResult, mergeRecovery, pendingStores, waitingOnProvider, type HoursResult,
} from '../src/tasks/hours-recovery';
import { HoursRecoveryService } from '../src/tasks/hours-recovery.service';

const owner: JwtUser = {
  id:'owner', email:'owner@example.test', roles:['user'], sectionId:'ops', adminModules:[], bpoPermissions:[],
};
const shopId = (index:number) => String(5700000000000000000n + BigInt(index));
const failure = (i:number) => ({shopId:shopId(i), rows:[i+8], error:'Could not authenticate.'});
const original = ():HoursResult => ({
  total:5, success:2, updated:1, unchanged:1, failed:3, partial:true, uncertain:0,
  failedShops:[
    {...failure(2), error:'Could not read store details after one retry (DiDi rate limit 10005).'},
    failure(3),
    {...failure(4), retryable:true, error:'Throttled on read'},
  ],
  detailRetries:{limited:3, recovered:1, exhausted:2},
});

test('only explicit failures and known legacy read throttles are eligible; corrupted totals fail closed', () => {
  const result=original();
  assert.equal(hoursResult(result), result);
  assert.equal(hoursResult({...result,success:1}), undefined);
  assert.equal(hoursResult({...result,failed:4}), undefined);
  assert.equal(hoursResult({...result,unchanged:2}), undefined);
  assert.equal(hoursResult({...result,failedShops:[failure(1),failure(1),failure(2)]}), undefined);
  assert.deepEqual(pendingStores(result).map(f=>f.shopId), [shopId(2),shopId(4)]);
  result.failedShops[0].error='Could not read store details after one retry (DiDi rate limit HTTP 429).';
  assert.equal(pendingStores(result).length,2);
  result.failedShops[0].uncertain=true;
  result.failedShops[2].retryable=false;
  assert.deepEqual(pendingStores(result),[]);
  const now=Date.now();
  result.failedShops[2].notBefore=new Date(now+10).toISOString();
  assert.equal(waitingOnProvider(result.failedShops,now),true);
  assert.equal(waitingOnProvider(result.failedShops,now+10),false);
  result.failedShops[2].notBefore='invalid';
  assert.equal(waitingOnProvider(result.failedShops,now+10),true);
});

test('merging a retry preserves successes, unrelated failures and audit history without double-counting', () => {
  const run={id:'run',actorId:owner.id,shopIds:[shopId(2),shopId(4)],requestedAt:new Date().toISOString()};
  const old=original();
  old.hoursProgress={pending:2,total:5,round:1,nextRetryAt:null};
  old.hoursRecovery=run;
  old.manualRecovery=[{id:'prior'}];
  const retry:HoursResult={
    total:2, success:1, updated:0, unchanged:1, failed:1, partial:true, uncertain:1, verifiedAfterUncertain:0,
    failedShops:[{...failure(4), retryable:true, uncertain:true}],
  };
  const result=mergeRecovery(old,retry,run);
  assert.ok(hoursResult(result));
  assert.deepEqual([result.total,result.updated,result.unchanged,result.failed,result.uncertain],[5,1,2,2,1]);
  assert.deepEqual(result.failedShops,[failure(3),retry.failedShops[0]]);
  assert.equal(result.hoursProgress,undefined);
  assert.equal(result.hoursRecovery,undefined);
  assert.equal(result.manualRecovery?.length,2);
  assert.deepEqual(result.manualRecovery?.[0],{id:'prior'});
  assert.equal(old.failed,3);
  assert.throws(()=>mergeRecovery(result,retry,run),/does not match/);
  assert.throws(()=>mergeRecovery(old,{...retry,failedShops:[failure(0)]},run),/does not match/);
  assert.throws(()=>mergeRecovery(old,retry,{...run,shopIds:[shopId(2),shopId(2)]}),/does not match/);
});

type Mutation = {where:Record<string,unknown>; data:Record<string,unknown>};
type Mode = 'ok' | 'queueDown' | 'claimed' | 'laterTask' | 'stepChanged';
async function fixture(t:TestContext, mode:Mode='ok', weekly=false, http?:(url:string, init:RequestInit)=>Promise<Response>) {
  const dir=await mkdtemp(join(tmpdir(),'hours-retry-test-'));
  t.mock.method(process,'cwd',()=>dir);
  t.after(()=>rm(dir,{recursive:true,force:true}));
  const network=t.mock.method(globalThis,'fetch',http ?? (async ()=>{throw new Error('Unexpected external API request');}));
  if (!http) t.after(()=>assert.equal(network.mock.callCount(),0));
  const key=randomBytes(32).toString('hex');
  const folder=join(dir,'uploads','.special-hours');
  const createdAt=new Date();
  const taskId=randomUUID();
  const brand={id:'brand',application:{id:'app',appId:'example'}};
  const shops=Array.from({length:5},(_,i)=>({
    id:'local-'+i,shopId:shopId(i),appShopId:'00'+i,
    ...(weekly ? {week:Array.from({length:7},()=>({hours:'10:00-20:00',sourceRow:8+i}))}
      : {periods:[{start:'2099-01-01',end:'2099-01-01',hours:'10:00-20:00',sourceRow:8+i}]}),
  }));
  const group={brand,shops,...(weekly?{weekly:true}:{})};
  const plan={live:true, simulation:false, plans:[
    {weekly,groups:[group,{...group,brand:{...brand,id:'other'}}]},
    {weekly:!weekly,groups:[group]},
  ]};
  const step={id:'step',taskId,status:'done',updatedAt:createdAt,startedAt:createdAt,completedAt:createdAt,
    failureReason:null,note:'Original log',result:original(),stepDefinition:{handler:{name:BUSINESS_HOURS_HANDLER}}};
  const task={id:taskId,taskTypeId:'hours',brandId:brand.id,status:'done',createdAt,updatedAt:createdAt,
    createdById:owner.id,stepInstances:[step],taskShops:shops.map(shop=>({shop:{...shop}}))};
  const request={createdAt,reviewId:Date.now()+'-'+randomUUID(),taskTypeId:task.taskTypeId,requesterId:owner.id,
    simulation:false,status:'direct',scheduleAt:null as Date|null};
  const policy={approvalRequired:false};
  const taskWrites:Mutation[]=[],stepWrites:Mutation[]=[];
  const locks:string[]=[], overlapQueries:unknown[]=[];
  const queues:Array<{stepId:string;id:string;runId:string;file:string}>=[];
  let claimed=false;
  const tx={
    $executeRaw:async (sql:TemplateStringsArray)=>{locks.push(sql.join(''));},
    task:{
      findFirst:async (q:unknown)=>{overlapQueries.push(q);return mode==='laterTask'?{id:'other'}:null;},
      updateMany:async (mutation:Mutation)=>{
        taskWrites.push(mutation);
        if (mutation.data.status==='in_progress') {
          if(claimed) return {count:0};
          claimed=true;
        }
        return {count:1};
      },
    },
    stepInstance:{
      updateMany:async (mutation:Mutation)=>{stepWrites.push(mutation);return {count:mode==='stepChanged'?0:1};},
    },
  };
  const db={
    hoursApprovalTask:{findUnique:async()=>({weekly,request})},
    taskSubmissionPolicy:{findUnique:async()=>policy},
    $transaction:async (fn:(db:typeof tx)=>Promise<void>)=>fn(tx),
  };
  const permissions={allowed:true};
  const hours={context:async()=>{if(!permissions.allowed) throw new ForbiddenException();}};
  const tasks={findOne:async(id:string, viewer:{accountId:string})=>{
    assert.equal(id,taskId);
    assert.ok(viewer.accountId);
    return task;
  }};
  const approvals={loadPlan:async(row:unknown,date:Date)=>{
    assert.equal(row,request);
    assert.equal(date,createdAt);
    return {plan};
  }};
  const engine={enqueueHoursRetry:async(stepId:string,id:string,runId:string)=>{
    const file=join(folder,'horarios-'+id+'-'+runId+'.enc');
    queues.push({stepId,id,runId,file});
    if(mode==='claimed') await unlink(file);
    if(mode==='queueDown'||mode==='claimed') throw new Error('No acknowledgement');
  }};
  const service=new HoursRecoveryService(db as never,{getOrThrow:()=>key} as never,approvals as never,
    hours as never,tasks as never,engine as never);
  const retry=(user=owner)=>service.retry(taskId,user);
  const detail=async (user=owner)=>{
    const result=await service.detail(task as never,user);
    return 'hoursRetry' in result ? result.hoursRetry : undefined;
  };
  return {request,step,task,permissions,policy,plan,shops,folder,key,queues,locks,overlapQueries,taskWrites,stepWrites,retry,detail};
}

for (const weekly of [true,false]) {
  test('manual '+(weekly?'weekly':'special')+' recovery filters the original encrypted plan and claims the same task once', async t=>{
    const f=await fixture(t,'ok',weekly);
    const snapshot=await f.detail();
    assert.equal(snapshot?.canRetry,true);
    assert.deepEqual(snapshot?.shopIds,[shopId(2),shopId(4)]);
    const calls=await Promise.allSettled([f.retry(),f.retry()]);
    assert.equal(calls.filter(x=>x.status==='fulfilled').length,1);
    const loser=calls.find(x=>x.status==='rejected');
    assert.ok(loser?.status==='rejected' && loser.reason instanceof ConflictException);
    assert.equal(f.queues.length,1);
    assert.equal(f.stepWrites.length,1);
    const [job]=f.queues;
    assert.equal(job.stepId,f.step.id);
    assert.equal(job.id,f.task.id);
    assert.equal((await readdir(f.folder)).length,1);
    const text=await readFile(job.file,'utf8');
    assert.ok(!text.includes(shopId(2)));
    const plan=JSON.parse(decrypt(text,f.key));
    assert.deepEqual(plan.shops,[f.shops[2],f.shops[4]]);
    assert.equal(!!plan.weekly,weekly);
    assert.equal(f.stepWrites[0].data.status,'in_progress');
    const result=f.stepWrites[0].data.result as HoursResult;
    assert.equal(result.hoursRecovery?.id,job.runId);
    assert.equal(result.hoursRecovery?.actorId,owner.id);
    assert.deepEqual(result.hoursProgress?.shopIds,[shopId(2),shopId(4)]);
    assert.equal(f.taskWrites[0].where.updatedAt,f.task.updatedAt);
    assert.equal(f.stepWrites[0].where.updatedAt,f.step.updatedAt);
    assert.match(f.locks[0],/pg_advisory_xact_lock/);
    assert.match(JSON.stringify(f.overlapQueries[0]),/local-2.*local-4/);
  });
}

test('retry requires current permissions, requester or admin, and the current approval policy', async t=>{
  const f=await fixture(t);
  const other={...owner,id:'other'};
  assert.equal((await f.detail(other))?.canRetry,false);
  await assert.rejects(f.retry(other),ForbiddenException);
  f.permissions.allowed=false;
  await assert.rejects(f.retry(),ForbiddenException);
  f.permissions.allowed=true;
  f.policy.approvalRequired=true;
  await assert.rejects(f.retry(),ForbiddenException);
  f.request.status='pending';
  await assert.rejects(f.retry(),ConflictException);
  f.request.status='approved';
  const admin:JwtUser={...other,roles:['admin']};
  assert.equal((await f.detail(admin))?.canRetry,true);
  assert.equal(f.queues.length,0);
  await f.retry(admin);
  assert.equal((f.stepWrites[0].data.result as HoursResult).hoursRecovery?.actorId,admin.id);
});

test('invalid, expired, simulation, scheduled, remapped or held requests never enqueue or write', async t=>{
  const f=await fixture(t);
  const block=()=>assert.rejects(f.retry(),ConflictException);
  f.step.result.failedShops[0].notBefore=new Date(Date.now()+360000).toISOString();
  assert.equal((await f.detail())?.canRetry,false);
  await block();
  delete f.step.result.failedShops[0].notBefore;
  f.request.scheduleAt=new Date(Date.now()+360000);
  await block();
  f.request.scheduleAt=null;
  f.plan.simulation=true;
  await block();
  f.plan.simulation=false;
  f.request.simulation=true;
  await block();
  f.request.simulation=false;
  const reviewId=f.request.reviewId;
  f.request.reviewId=(Date.now()-16*86_400_000)+'-'+randomUUID();
  await block();
  f.request.reviewId=reviewId;
  f.shops[2].appShopId='changed';
  await block();
  f.shops[2].appShopId='002';
  const target=f.shops[2];
  assert.ok('periods' in target);
  target.periods[0].start=target.periods[0].end='2020-01-01';
  await block();
  f.step.result.failedShops=[failure(0),failure(1),failure(2)];
  await block();
  f.task.status=f.step.status='in_progress';
  f.step.result.hoursProgress={pending:2,total:5,round:1,nextRetryAt:null};
  assert.equal((await f.detail())?.canRetry,false);
  await block();
  assert.equal(f.queues.length+f.taskWrites.length+f.stepWrites.length,0);
});

test('a conflicting schedule or step version prevents publishing and removes the unclaimed file', async t=>{
  for (const mode of ['laterTask','stepChanged'] as const) {
    const f=await fixture(t,mode);
    await assert.rejects(f.retry(),ConflictException);
    assert.equal(f.queues.length,0);
    assert.deepEqual(await readdir(f.folder),[]);
  }
});

test('lost queue acknowledgements restore only a retry not already claimed by a worker', async t=>{
  for (const mode of ['queueDown','claimed'] as const) {
    const f=await fixture(t,mode);
    await assert.rejects(f.retry(),ServiceUnavailableException);
    assert.equal(f.queues.length,1);
    assert.deepEqual(await readdir(f.folder),[]);
    const writes=mode==='queueDown'?2:1;
    assert.equal(f.taskWrites.length,writes);
    assert.equal(f.stepWrites.length,writes);
    if(mode==='queueDown'){
      const restore=f.stepWrites[1];
      assert.deepEqual(restore.where.result,{path:['hoursRecovery','id'],equals:f.queues[0].runId});
      assert.equal(restore.data.result,f.step.result);
      assert.equal(restore.data.note,f.step.note);
      assert.equal(f.taskWrites[1].data.status,f.task.status);
    }
  }
});

test('worker ignores stale jobs, rechecks pending stores and never replays an uncertain write', async t=>{
  const reads:string[]=[], writes:string[]=[];
  const f=await fixture(t,'ok',false,async(input,init)=>{
    const url=new URL(input);
    const code=url.searchParams.get('app_shop_id');
    const ok=(data:object)=>Response.json({errno:0,data});
    switch(url.pathname){
      case '/v1/auth/authtoken/refresh': return ok({refresh_token:'test'});
      case '/v1/auth/authtoken/get': return ok({auth_token:code});
      case '/v1/shop/shop/detail': {
        const shop=url.searchParams.get('auth_token')!;
        reads.push(shop);
        return ok({shop_id:shopId(Number(shop)),app_shop_id:shop,biz_holiday_time:[]});
      }
      case '/v1/shop/shop/update':
        writes.push(JSON.parse(String(init.body)).app_shop_id);
        return ok({});
      default: throw new Error('Unexpected endpoint');
    }
  });
  f.step.result.failedShops[2].uncertain=true;
  f.step.result.uncertain=1;
  await f.retry();
  const [job]=f.queues;
  const before=process.env;
  process.env={...before,NODE_ENV:'test',APP_SECRET_ENCRYPTION_KEY:f.key,
    BULK_SPECIAL_HOURS_LIVE:'true',BULK_HOURS_SIMULATION:'false'};
  t.after(()=>{process.env=before;});
  const step={result:f.stepWrites[0].data.result,note:f.step.note,task:f.task};
  const db={
    stepInstance:{findFirst:async()=>step},
    brandMenuCategory:{findMany:async()=>[]},
    task:{
      findFirst:async()=>null,
      findUnique:async()=>({...f.task,formValues:[],
        brand:{id:'brand',application:{id:'app',appId:'example',appSecret:encrypt('test',f.key)}},
        taskShops:f.shops.map(shop=>({shop:{...shop,brandId:'brand',status:'integrated'}}))}),
    },
  };
  type Outcome={status:string;note:string;result:HoursResult};
  const outcomes:Outcome[]=[];
  const engine={runAutomaticHandlerUnderFence:async(_s:string,_t:string,effect:()=>Promise<Outcome>)=>{
    outcomes.push(await effect());
    return true;
  }};
  const worker=new HandlerProcessor(engine as never,db as never,{get:()=>f.key} as never,
    {} as never,{} as never,{} as never);
  const run=(hoursRetryId?:string)=>worker.process({attemptsMade:0,opts:{attempts:1},data:{
    handlerName:BUSINESS_HOURS_HANDLER,taskId:job.id,stepInstanceId:job.stepId,hoursRetryId,
  }} as never);
  await run();
  await run(randomUUID());
  assert.equal(outcomes.length,0);
  assert.deepEqual(reads,[]);
  await run(job.runId);
  assert.deepEqual(reads,['002','004']);
  assert.deepEqual(writes,['002']);
  const [{status,note,result}]=outcomes;
  assert.equal(status,'completed');
  assert.match(note,/Original log/);
  assert.deepEqual([result.updated,result.unchanged,result.failed,result.uncertain],[2,1,2,1]);
  assert.deepEqual(result.failedShops.map(s=>s.shopId),[shopId(3),shopId(4)]);
  assert.equal(result.hoursRecovery,undefined);
  assert.deepEqual(await readdir(f.folder),[]);
});
