import { dispatchWithTestApproval } from './helpers/hours-approval';
import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import type { Prisma } from '@prisma/client';
import type { JwtUser } from '../src/auth/types/jwt-user.interface';
import * as ExcelJS from 'exceljs';
import { mkdir, mkdtemp, readdir, rm, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { calendarDate, expandPeriods, groupHours, HoursRow, normalizeHours, readHours, resolveBrands } from '../src/tasks/special-hours';
import { hoursApprovalExpiresAt, HoursReviewService } from '../src/tasks/special-hours-review.service';
import { TaskValidationService } from '../src/tasks/task-validation.service';
import { SpecialHoursService } from '../src/tasks/special-hours.service';
import { groupWeekly, readWeekly, WEEKDAYS } from '../src/tasks/weekly-hours';
import { hoursTemplate, merchantTemplate, weeklyTemplate } from './fixtures/legacy-business-hours';
import { mergeHolidays, runSpecialHours } from '../src/queue/handlers/special-hours';

const start='2030-06-01', end='2030-06-30', mid='2030-06-15';
const brands=['North Market','Sun Pharmacy'].map((brandName,i)=>({
  id:'brand'+i,brandName,brandId:'100000000000000000'+i,application:{id:'app'+i,appId:'2000'+i},country:'MX',
}));
const shops=['0011','0012','0011'].map((appShopId,i)=>({
  id:'store'+i,brandId:brands[i===2?1:0].id,shopId:'570000000000000000'+i,appShopId,name:'Shop '+i,
}));
const all:HoursRow={row:8,brand:brands[0].brandName,brandId:'',shopId:'ALL',name:'',start,end,hours:'08:00-18:00'};
const one:HoursRow={...all,row:9,brand:'',shopId:shops[0].shopId,start:mid,end:mid,hours:'CLOSED'};
const other:HoursRow={...all,row:10,brand:'',brandId:brands[1].brandId};
function plan(rows:HoursRow[],ambiguous=new Set<string>()) {
  return groupHours(resolveBrands({issues:[],ignored:0,rows},brands,shops),shops,ambiguous);
}
async function book(rows:ExcelJS.CellValue[][]) {
  const wb=new ExcelJS.Workbook();
  const sheet=wb.addWorksheet('Hours');
  sheet.getRow(7).values=[null,'Brand Name','Brand ID','Shop ID','Store Name','Start Date','End Date','Hours'];
  rows.forEach((row,i)=>{sheet.getRow(8+i).values=[null,...row];});
  return Buffer.from(await wb.xlsx.writeBuffer());
}
test('template has seven fixed columns, prefilled text IDs and a 30-day range in one row',async()=>{
  const blank=await readHours(await hoursTemplate(),'2026-12-15');
  assert.deepEqual(blank.issues.map(i=>i.cell),['H8']);
  const wb=new ExcelJS.Workbook();
  const bytes=await hoursTemplate({start,end},[
    {brand:brands[0],shopId:'ALL',name:null},
    {...shops[0],brand:brands[0]},{...shops[1],brand:brands[0]},
  ]);
  await wb.xlsx.load(Uint8Array.from(bytes).buffer);
  const sheet=wb.getWorksheet('Hours')!;
  assert.equal(sheet.columnCount,8); // seven inputs and the gutter
  assert.equal(sheet.getCell('C8').value,brands[0].brandId);
  assert.equal(sheet.getCell('D8').value,'ALL');
  assert.equal(sheet.getCell('D9').value,shops[0].shopId);
  assert.equal(sheet.getCell('D9').numFmt,'@');
  assert.equal(calendarDate(sheet.getCell('F8').value),start);
  assert.equal(calendarDate(sheet.getCell('G8').value),end);
  sheet.getCell('H8').value='08:00-18:00';
  sheet.getCell('F9').value=mid;
  sheet.getCell('G9').value=null;
  sheet.getCell('H9').value='closed';
  const parsed=await readHours(Buffer.from(await wb.xlsx.writeBuffer()),'2026-12-15');
  assert.deepEqual(parsed.issues,[]);
  assert.equal(parsed.ignored,1);
  assert.equal(parsed.rows[1].end,mid);
  assert.equal(plan(parsed.rows).groups[0].shops[0].periods[1].hours,'CLOSED');
});
test('store wins for one day and inherits both sides of the brand range, independent of row order',()=>{
  for(const rows of [[all,one,other],[one,all,other]]) {
    const {groups,issues}=plan(rows);
    assert.deepEqual(issues,[]);
    assert.deepEqual(groups.map(g=>g.shops.length),[2,1]);
    const periods=groups[0].shops[0].periods;
    assert.deepEqual(periods.map(p=>[p.start,p.end,p.source,p.sourceRow]),[
      [start,'2030-06-14','brand',8],[mid,mid,'exception',9],['2030-06-16',end,'brand',8],
    ]);
    const daily=expandPeriods(periods);
    assert.equal(daily.length,30);
    assert.equal(daily[14].hours,'CLOSED');
    assert.equal(daily[15].hours,'08:00-18:00');
    assert.equal(groups[0].shops[1].periods.length,1);
    assert.equal(groups[1].shops[0].id,'store2');
  }
});
test('separate ranges, boundary overrides, end-of-year and leap dates work without filling gaps',()=>{
  const result=plan([{...all,start:'2031-12-31',end:'2032-01-02'},
    {...one,start:'2032-01-02',end:'2032-01-04'}, {...one,row:11,start:'2032-02-28',end:'2032-03-01'}]);
  assert.deepEqual(result.issues,[]);
  const periods=result.groups[0].shops[0].periods;
  assert.deepEqual(periods.map(r=>r.source),['brand','exception','shop','shop']);
  assert.deepEqual(expandPeriods(periods).map(c=>c.date),['2031-12-31','2032-01-01','2032-01-02','2032-01-03','2032-01-04','2032-02-28','2032-02-29','2032-03-01']);
  assert.equal(plan([all,{...all,row:11,start:'2030-07-01',end:'2030-07-02'}]).issues.length,0);
});
test('invalid IDs, past dates, missing inputs, unsupported columns, reversed ranges and invalid shifts identify their cells',async()=>{
  const id=shops[0].shopId;
  const parsed=await readHours(await book([
    ['',brands[0].brandId,'',null,start,null,'CLOSED'],
    ['','','ALL',null,start,end,'CLOSED'],
    [null,1e18,id,null,start,end,'CLOSED'],
    ['',brands[0].brandId,'ALL','Wrong',start,null,'CLOSED'],
    ['',null,id,null,start,null,'08:00-16:00,12:00-14:00'],
    ['',null,id,null,start,end,{formula:'1+1',result:2}],
    ['',null,id,null,end,start,'CLOSED'],
    ['',null,id,null,'2030-05-31',null,'CLOSED'],
    ['',null,id,null,'2030-02-31',null,'CLOSED'],
    ['',null,id,null,start,'2032-12-01','CLOSED'],
    ['',null,Number(id),null,start,null,'CLOSED'],
    ['',null,'0011',null,start,end,'CLOSED'],
    ['',null,id,null,start,end,'CLOSED','08:00-12:00'],
    ['',null,id,null,start,null,'CLOSED'],
  ]),start);
  for(const cell of ['D8','B9','C10','E11','H12','H13','G14','F15','F16','G17','D18','D19','I20']) {
    assert.ok(parsed.issues.some(i=>i.cell===cell),cell);
  }
  assert.equal(parsed.rows.at(-1)!.end,start);
});
test('conflicting IDs, unavailable targets, ambiguous bindings and overlapping periods cannot be submitted',()=>{
  for(const rows of [[all,{...all,row:11,start:end}],[one,{...one,row:12}],[{...one,name:'Other'}],
    [{...one,brand:brands[1].brandName}],[{...one,brandId:brands[1].brandId}],[{...one,shopId:'0011'}]]) {
    assert.ok(plan(rows).issues.length);
  }
  assert.ok(plan([all],new Set(['store0'])).issues.length);
  assert.equal(resolveBrands({rows:[one,all],issues:[],ignored:0},[brands[1]],shops).rows.length,0);
  const ambiguous=[brands[0],{...brands[1],brandName:all.brand}];
  assert.ok(resolveBrands({rows:[all],issues:[],ignored:0},ambiguous).issues.length);
  assert.equal(resolveBrands({rows:[{...all,brandId:brands[0].brandId}],issues:[],ignored:0},ambiguous).issues.length,0);
  assert.ok(groupHours(resolveBrands({rows:[all],issues:[],ignored:0},brands),[],new Set()).issues.length);
});
test('thousands of stores keep only one period each for a month',()=>{
  const many=Array.from({length:5000},(_,i)=>({...shops[0],id:String(i),appShopId:'s'+i,shopId:'570000000000000'+String(i).padStart(4,'0')}));
  const result=groupHours(resolveBrands({rows:[all],issues:[],ignored:0},brands),many,new Set());
  assert.equal(result.issues.length,0);
  assert.equal(result.groups[0].shops.length,5000);
  assert.equal(result.groups[0].shops.reduce((n,s)=>n+s.periods.length,0),5000);
});
test('explicit closures and sorted shifts, no implied closure from invalid hours',()=>{
  assert.equal(normalizeHours('15:00-21:00,8:00-12:00'),'08:00-12:00,15:00-21:00');
  assert.equal(normalizeHours('0:00-24:00'),'00:00-24:00');
  for(const item of ['','–','25:00-26:00','23:00-01:00','09:00-09:00','08:00-15:00,12:00-19:00']) assert.throws(()=>normalizeHours(item));
});
test('calendar merge preserves unrelated dates and avoids repeated writes',()=>{
  const current=[{biz_holiday:'2030-12-21',rest_all_day:true,biz_time:[]}];
  const changes=expandPeriods(plan([one]).groups[0].shops[0].periods);
  const merged=mergeHolidays(current,changes);
  assert.ok(merged.changed);
  assert.equal(merged.overrides.length,2);
  assert.deepEqual(merged.overrides[1],{bizHoliday:'2030-12-21',restAllDay:true,bizTime:[]});
  assert.equal(mergeHolidays(merged.overrides,changes).changed,false);
  for(const invalid of [null,{},[{}],[...current,...current]]) assert.throws(()=>mergeHolidays(invalid,changes));
});
for (const weekly of [false,true]) test((weekly?'Permanent':'Special')+' hours, preview mode, revalidation, atomic per-brand dispatch, per-store tokens and mocked DiDi writes',async()=>{
  const folder=await mkdtemp(join(tmpdir(),'bulk-special-hours-'));
  const cwd=process.cwd(), realFetch=global.fetch;
  const environment={...process.env};
  const key='ab'.repeat(32);
  let live=false, committed=false;
  const config={
    get:(name:string)=>live && name===(weekly?'BULK_PERMANENT_HOURS_LIVE':'BULK_SPECIAL_HOURS_LIVE')?'true':'false',
    getOrThrow:(name:string)=>name==='JWT_SECRET'?'test-only':key,
  };
  const type={stepDefinitions:[{id:'step',executionType:'automatic',handler:{name:'schedule_update_business_hours'}}],
    formFields:[{id:'brand',tipo:'select_brand'},{id:'excel',tipo:'file',label:'Excel File'}]};
  const user:JwtUser={id:'requester',roles:['user'],email:'requester@example.test',sectionId:null,adminModules:[],bpoPermissions:[]};
  let access=true;
  const validation={assertTaskTypeAccess:async()=>{
    if (!access) throw new Error('Access denied');
    return type;
  }};
  const tx={$executeRaw:async()=>1,taskShop:{findFirst:async()=>null}};
  const catalog=shops.map(s=>({...s,status:'integrated',brand:{applicationId:brands.find(b=>b.id===s.brandId)!.application.id}}));
  const actions:{id:string;brandId:string;shopIds:string[];filename:string}[]=[];
  const prisma={
    brand:{findMany:async({where}:Prisma.BrandFindManyArgs)=>{
      assert.deepEqual(where,{deletedAt:null,application:{is:{deletedAt:null}}});
      return brands;
    }},
    shop:{findMany:async()=>catalog},
    task:{count:async()=>committed ? 2 : 0},
    $transaction:async(callback:(trx:typeof tx)=>Promise<unknown>)=>{
      const result=await callback(tx);committed=true;return result;
    },
  };
  const tasks={persistTask:async(_tx:unknown,_type:unknown,dto:{formValues:{value:string}[]},uid:string,
    brandId:string,shopIds:string[],id:string)=>{
    assert.equal(committed,false);
    assert.equal(uid,user.id);
    actions.push({id,brandId,shopIds,filename:dto.formValues[1].value});
    return {created:{id},onboarding:{blockedByBrand:false}};
  }};
  const activated:string[]=[];
  const engine={advanceTask:async(id:string)=>{assert.ok(committed);activated.push(id);}};
  const service=new SpecialHoursService(prisma as never,validation as never,tasks as never,engine as never,config as never);
  const file={originalname:'hours.xlsx',buffer:weekly? await weeklyBook([
    [null,null,shops[0].shopId,null,'10:00-13:00,15:00-22:00'],
    [brands[0].brandName,null,'ALL',null,...Array(6).fill('08:00-18:00'),'Closed'],
    [null,brands[1].brandId,'ALL',null,...Array(7).fill('Open 24 hours')],
  ]):await book([
    [null,brands[0].brandId,shops[0].shopId,null,start,null,'10:00-13:00,15:00-22:00'],
    [null,brands[0].brandId,'ALL',null,start,end,'CLOSED'],
    [null,brands[1].brandId,'ALL',null,start,null,'CLOSED'],
  ])} as Express.Multer.File;
  const sent:Record<string,any>[]=[];
  try {
    process.chdir(folder);
    process.env.BULK_SPECIAL_HOURS_LIVE='true';
    process.env.BULK_PERMANENT_HOURS_LIVE='true';
    process.env.APP_SECRET_ENCRYPTION_KEY=key;
    global.fetch=async(input,init)=>{
      const url=new URL(String(input));
      const p=url.searchParams;
      const response=(data:unknown)=>new Response(JSON.stringify({errno:0,data}));
      if (url.pathname.endsWith('/refresh')) return response({refresh_token:'refresh'});
      if (url.pathname.endsWith('/get')) return response({auth_token:p.get('app_id')+'-'+p.get('app_shop_id')});
      if (url.pathname.endsWith('/detail')) {
        const shop=shops.find(s=>brands.find(b=>b.id===s.brandId)!.application.appId+'-'+s.appShopId===p.get('auth_token'))!;
        return response({shop_id:shop.shopId,app_shop_id:shop.appShopId,biz_holiday_time:[],
          biz_day_time:shop.id===shops[2].id ? [{biz_day:[1,2,3,4,5,6,7],biz_time:[{begin:'00:00',end:'24:00'}]}] : []});
      }
      assert.equal(url.pathname,'/v1/shop/shop/update');
      sent.push(JSON.parse(String(init!.body)));
      return response({});
    };
    assert.equal((await service.preview('type',user,file)).confirmation,null);
    await assert.rejects(dispatchWithTestApproval(service,'type',user,file,'fake'),/Preview only/);
    live=true;
    const preview=await service.preview('type',user,file);
    assert.equal(preview.errors,0);
    assert.equal(preview.groups[0].shops[0].shopId,shops[0].shopId);
    assert.equal('appShopId' in preview.groups[0].shops[0],false);
    const token=preview.confirmation!;
    access=false;
    await assert.rejects(service.preview('type',user,file),/Access denied/);
    await assert.rejects(dispatchWithTestApproval(service,'type',user,file,token),/Access denied/);
    access=true;
    await assert.rejects(dispatchWithTestApproval(service,'type',{...user,id:'other'},file,token),/preview/);
    assert.equal(actions.length,0);
    catalog[0].name='Changed';
    await assert.rejects(dispatchWithTestApproval(service,'type',user,file,token),/preview/);
    catalog[0].name=shops[0].name;
    const result=await dispatchWithTestApproval(service,'type',user,file,token);
    assert.equal(result.tasks.length,2);
    assert.deepEqual(activated,actions.map(a=>a.id));
    await assert.rejects(dispatchWithTestApproval(service,'type',user,file,token),/already confirmed/);
    for(const job of actions) {
      const brand=brands.find(b=>b.id===job.brandId)!;
      const ctx={taskId:job.id,hoursScopeValid:true,brand:{...brand,application:{...brand.application,appSecret:'example'}},
        targetShops:shops.filter(s=>job.shopIds.includes(s.id)),addNote:()=>{},isLastAttempt:false};
      await assert.rejects(runSpecialHours({...ctx,targetShops:[]} as never,job.filename,weekly),/changed/);
      await assert.rejects(runSpecialHours(ctx as never,job.filename,!weekly),/does not match/);
      const report=await runSpecialHours(ctx as never,job.filename);
      assert.equal(report.unchanged,weekly && job.brandId===brands[1].id?1:0);
      assert.equal(report.failed,0);
    }
    if (weekly) {
      assert.deepEqual(sent.map(s=>s.auth_token),['20000-0011','20000-0012']);
      assert.ok(sent.every(s=>!('biz_holiday_time' in s)));
      assert.deepEqual(sent[0].biz_day_time,[
        {bizDay:[1],bizTime:[{begin:'10:00',end:'13:00'},{begin:'15:00',end:'22:00'}]},
        {bizDay:[2,3,4,5,6],bizTime:[{begin:'08:00',end:'18:00'}]},
      ]);
      assert.deepEqual(sent[1].biz_day_time,[{bizDay:[1,2,3,4,5,6],bizTime:[{begin:'08:00',end:'18:00'}]}]);
    } else {
    assert.equal(sent.length,3);
    assert.deepEqual(sent.map(s=>s.auth_token),['20000-0011','20000-0012','20001-0011']);
    assert.deepEqual(sent[0].biz_holiday_time[0].bizTime,[{begin:'10:00',end:'13:00'},{begin:'15:00',end:'22:00'}]);
    assert.equal(sent[0].biz_holiday_time.length,30);
    assert.equal(sent[0].biz_holiday_time[1].restAllDay,true);
    assert.equal(sent[0].biz_holiday_time[29].bizHoliday,end);
    assert.equal(sent[1].biz_holiday_time[0].restAllDay,true);
    assert.ok(sent.every(s=>!('biz_day_time' in s)));
    }
    assert.deepEqual(await readdir(join(folder,'uploads','.special-hours')),[]);
  } finally {
    global.fetch=realFetch;process.chdir(cwd);
    for(const key of ['BULK_SPECIAL_HOURS_LIVE','BULK_PERMANENT_HOURS_LIVE','APP_SECRET_ENCRYPTION_KEY']) {
      if (environment[key]===undefined) delete process.env[key]; else process.env[key]=environment[key];
    }
    await rm(folder,{recursive:true,force:true});
  }
});

test('all 30 example rows parse with a fictional catalog, including the intentional blank',async()=>{
  const wb=new ExcelJS.Workbook();
  await wb.xlsx.load(Uint8Array.from(await hoursTemplate()).buffer);
  const examples=wb.getWorksheet('Examples')!, data=wb.getWorksheet('Hours')!;
  let count=0;
  examples.eachRow(row=>{
    const id=String(row.getCell(4).value??'');
    if (id!=='ALL' && !/^\d{19}$/.test(id)) return;
    for (let c=2;c<=8;c++) data.getCell(8+count,c).value=row.getCell(c).value;
    count++;
  });
  assert.equal(count,30);
  assert.match(String(data.getCell('B6').value),/replaces the previous hours/);
  const parsed=await readHours(Buffer.from(await wb.xlsx.writeBuffer()),'2026-12-15');
  assert.deepEqual(parsed.issues,[]);
  assert.equal(parsed.ignored,1);
  assert.equal(parsed.rows.length,29);
  const demoBrands = ['North Market','Sun Pharmacy','Lake Foods'].map((brandName,i)=>({
    id:'b'+i,brandName,brandId:'100000000000000000'+(i+1),country:'MX',application:{id:'a'+i,appId:'a'+i},
  }));
  const demoShops=['Central','Park','West','Harbor'].map((name,i)=>({
    id:'s'+i,shopId:'570000000000000000'+(i+1),appShopId:'A'+i,brandId:'b'+Math.max(0,i-1),name,
  }));
  const result=groupHours(resolveBrands(parsed,demoBrands,demoShops),demoShops,new Set());
  assert.deepEqual(result.issues,[]);
  assert.equal(result.groups.length,3);
  const central=expandPeriods(result.groups[0].shops[0].periods);
  assert.equal(central.find(d=>d.date==='2030-06-20')?.hours,'08:00-13:00,15:00-20:00');
  assert.equal(central.find(d=>d.date==='2030-06-21')?.hours,'08:00-18:00');
});

test('one update overwrites both old shifts only on matching dates and preserves the gap in new shifts',()=>{
  const before=mergeHolidays([],[
    {date:start,hours:'07:00-11:00,12:00-16:00'},{date:mid,hours:'09:00-18:00'},
  ]).overrides;
  const after=mergeHolidays(before,[{date:start,hours:'08:00-13:00,15:00-20:00'}]);
  assert.equal(after.overrides.length,2);
  assert.deepEqual(after.overrides[0].bizTime,[{begin:'08:00',end:'13:00'},{begin:'15:00',end:'20:00'}]);
  assert.deepEqual(after.overrides[1],before[1]);
  const replaced=mergeHolidays(after.overrides,[{date:start,hours:'10:00-16:00'}]);
  assert.deepEqual(replaced.overrides[0].bizTime,[{begin:'10:00',end:'16:00'}]);
});

test('encrypted hours history lasts 15 days without extending the 24h review deadline',async()=>{
  const cwd=process.cwd(),folder=await mkdtemp(join(tmpdir(),'review-files-')),now=Date.now;
  const owner={id:'creator',roles:[],email:'creator@example.test'} as never;
  const admin={id:'admin',roles:['admin']} as never;
  const peer={id:'peer',roles:['user']} as never;
  const bytes=await book([[null,'','ALL','',start,end,'CLOSED']]);
  try {
    process.chdir(folder);
    const review=new HoursReviewService({getOrThrow:()=> 'cb'.repeat(32)} as never);
    const t=now();
    Date.now=()=>t;
    const id=await review.save('special',owner,'Multi-brand','example.xlsx',bytes);
    const dir=join(folder,'uploads','.hours-review');
    const disk=await readFile(join(dir,'.'+id+'.bin'));
    assert.equal(disk.includes(bytes),false);
    assert.equal((await readFile(join(dir,'.'+id+'.meta'),'utf8')).includes('creator@example.test'),false);
    assert.equal((await review.list('special',owner)).length,1);
    assert.equal((await review.list('special',admin)).length,1);
    assert.equal((await review.list('special',peer)).length,0);
    await assert.rejects(review.download(id,'special',peer),/unavailable/);
    await assert.rejects(review.download(id,'weekly',admin),/unavailable/);
    await assert.rejects(review.download('../special','special',admin),/unavailable/);
    for(const invalid of ['../'+id, '..\\'+id, id+'.bin', id+'/../'+id]) {
      assert.equal(await review.available(invalid),false);
      await assert.rejects(review.download(invalid,'special',admin),/unavailable/);
    }
    const day=86_400_000;
    assert.equal(hoursApprovalExpiresAt(id),t+day);
    Date.now=()=>t+day;
    await review.purge();
    assert.ok(await review.available(id));
    assert.equal((await review.list('special',owner))[0].expiresAt,t+15*day);
    Date.now=()=>t+15*day-1;
    await review.purge();
    assert.deepEqual((await review.download(id,'special',owner)).bytes,bytes);
    assert.deepEqual((await review.download(id,'special',admin)).bytes,bytes);
    await assert.rejects(review.download(id,'special',peer),/unavailable/);
    await assert.rejects(review.download(id,'weekly',admin),/unavailable/);
    await assert.rejects(review.download(id,'special',admin,true),/unavailable/);
    await writeFile(join(dir,'untouched.txt'),'protected');
    await review.save('weekly',owner,'Weekly','second.xlsx',bytes);
    Date.now=()=>t+15*day;
    assert.equal(await review.available(id),false);
    assert.equal((await review.list('special',owner)).length,0);
    await assert.rejects(review.download(id,'special',owner),/expired/);
    await review.purge();
    assert.deepEqual((await readdir(dir)).filter(f=>f.includes(id)),[]);
    assert.equal((await review.list('weekly',owner)).length,1);
    assert.equal(await readFile(join(dir,'untouched.txt'),'utf8'),'protected');
  } finally {Date.now=now;process.chdir(cwd);await rm(folder,{recursive:true,force:true});}
});

test('weekly and single-brand special hours preserve the original only after a valid upload',async()=>{
  const cwd=process.cwd();
  const folder=await mkdtemp(join(tmpdir(),'review-upload-'));
  const filename='552b8727-3fc8-4451-a956-6ad88359b352.xlsx';
  await mkdir(join(folder,'uploads','temp'),{recursive:true});
  process.chdir(folder);
  try {
    for(const weekly of [true,false]) {
      const workbook=new ExcelJS.Workbook(),sheet=workbook.addWorksheet('Sheet1');
      sheet.addRow(weekly ? ['Shop ID','Monday','Tuesday','Wednesday','Thursday','Friday','Saturday','Sunday'] : ['Shop ID','Date 1','Schedule 1']);
      const hours='08:00-13:00,15:00-20:00';
      sheet.addRow(weekly?[shops[0].shopId,...Array(7).fill(hours)]:[shops[0].shopId,mid,hours]);
      const bytes=Buffer.from(await workbook.xlsx.writeBuffer());
      const path=join(folder,'uploads','temp',filename);
      await writeFile(path,bytes);
      const name=weekly?'schedule_update_permanent':'schedule_update_dates';
      const task={active:true,formFields:[{id:'field',tipo:'file'}],stepDefinitions:[{handler:{name}}]};
      const saved: Buffer[]=[];
      const validation=new TaskValidationService(
        {taskSubmissionPolicy:{findMany:async()=>[]},taskType:{findUnique:async()=>task}} as never,{} as never,{can:async()=>true} as never,
        {save:async(_type:string,_user:unknown,kind:string,_name:string,data:Buffer)=>{
          assert.equal(kind,weekly?'Weekly':'Single brand');saved.push(data);
          return '1700000000000-' + (weekly ? '1' : '2') + filename.slice(1, -5);
        }} as never);
      const file={path,filename,originalname:'Schedule.xlsx'} as Express.Multer.File;
      const user={id:'creator',email:'creator@example.test'} as never;
      const accepted=await validation.validateUpload('type','field',file,user);
      assert.ok(accepted.canProceed,accepted.summary);
      assert.deepEqual(saved,[bytes]);
      assert.ok('tempPath' in accepted);
      assert.equal(accepted.tempPath,'1700000000000-' + (weekly ? '1' : '2') + filename.slice(1));
      await assert.rejects(readFile(path),{code:'ENOENT'});
      assert.deepEqual(await readFile(join(folder,'uploads','temp',accepted.tempPath)),bytes);
      await writeFile(path,'invalid');
      assert.equal((await validation.validateUpload('type','field',file,user)).canProceed,false);
      assert.equal(saved.length,1);
    }
  } finally {process.chdir(cwd);await rm(folder,{recursive:true,force:true});}
});

test('merchant template keeps its dropdown, IDs, dates and accepts the same changes as the standard workbook',async()=>{
  const original=await merchantTemplate(brands[0],shops.slice(0,2),{start,end});
  const wb=new ExcelJS.Workbook();
  await wb.xlsx.load(Uint8Array.from(original).buffer);
  const sheet=wb.getWorksheet('Stores')!;
  assert.equal(sheet.getCell('G5').value,brands[0].brandId);
  assert.equal(sheet.getCell('C5').value,brands[0].brandName);
  assert.equal(sheet.getCell('C8').value,shops[0].shopId);
  assert.equal(sheet.getCell('C8').numFmt,'@');
  assert.equal(calendarDate(sheet.getCell('D8').value),start);
  assert.equal(calendarDate(sheet.getCell('E8').value),end);
  assert.equal(sheet.getCell('F8').dataValidation.type,'list');
  assert.ok(sheet.getCell('F8').dataValidation.formulae?.[0].toString().includes('Special hours'));
  sheet.getCell('F8').value='Special hours';
  sheet.getCell('G8').value=8/24;
  sheet.getCell('H8').value='13:00';
  sheet.getCell('I8').value='15:00';
  sheet.getCell('J8').value=20/24;
  sheet.getCell('F9').value='No change';
  const parsed=await readHours(Buffer.from(await wb.xlsx.writeBuffer()),'2026-12-15');
  assert.equal(parsed.merchant,true);
  assert.deepEqual(parsed.issues,[]);
  assert.equal(parsed.ignored,1);
  assert.equal(parsed.rows[0].hours,'08:00-13:00,15:00-20:00');
  const standard=await readHours(await book([[brands[0].brandName,brands[0].brandId,shops[0].shopId,shops[0].name,start,end,parsed.rows[0].hours]]),start);
  assert.deepEqual(plan(parsed.rows).groups,plan(standard.rows).groups);
  assert.equal(expandPeriods(plan(parsed.rows).groups[0].shops[0].periods).length,30);
});
test('each merchant example is readable, including closure, 24 hours, no changes, two shifts and midnight',async()=>{
  const bytes=await merchantTemplate(brands[0],shops.slice(0,2));
  const wb=new ExcelJS.Workbook();
  await wb.xlsx.load(Uint8Array.from(bytes).buffer);
  const sheet=wb.getWorksheet('Stores')!,examples=wb.getWorksheet('Examples')!;
  for(let r=8;r<=17;r++) for(let c=2;c<=10;c++) sheet.getCell(r,c).value=examples.getCell(r,c).value;
  const result=await readHours(Buffer.from(await wb.xlsx.writeBuffer()),'2026-12-15');
  assert.deepEqual(result.issues,[]);
  assert.equal(result.rows.length,9);
  assert.equal(result.ignored,1);
  assert.equal(result.rows[1].hours,'CLOSED');
  assert.equal(result.rows[2].hours,'08:00-13:00,15:00-20:00');
  assert.equal(result.rows[3].hours,'00:00-24:00');
  assert.equal(result.rows[5].hours,'20:00-24:00');
  assert.equal(result.rows[6].hours,'00:00-02:00,10:00-14:00');
});
test('merchant uploads reject ALL, mixed brands, missing shifts, ambiguous times and incompatible combinations',async()=>{
  const wb=new ExcelJS.Workbook();
  await wb.xlsx.load(Uint8Array.from(await merchantTemplate(brands[0],shops.slice(0,2))).buffer);
  const sheet=wb.getWorksheet('Stores')!;
  const invalid=[
    ['ALL','Closed'],
    [shops[0].shopId,'Special hours','08:00','12:00','14:00'],
    [shops[0].shopId,'Closed','08:00'],
    [shops[0].shopId,'Special hours','08:00','14:00','13:00','18:00'],
    [shops[0].shopId,'No change','08:00'],
    [shops[0].shopId,'Open 24 hours','11:00'],
    [shops[0].shopId,'Maybe'],
    [shops[0].shopId,'Special hours','08:00'],
    [shops[0].shopId,'Special hours','20:00','02:00'],
    [shops[2].shopId,'Closed'],
  ];
  invalid.forEach(([id,action,...times],i)=>{
    sheet.getRow(8+i).values=[null,null,id,start,null,action,...times];
  });
  const result=await readHours(Buffer.from(await wb.xlsx.writeBuffer()),'2026-12-15');
  for(const cell of ['C8','J9','F10','G11','F12','F13','F14','H15','G16']) assert.ok(result.issues.some(i=>i.cell===cell),cell);
  assert.equal(result.rows.length,1);
  const resolved=plan(result.rows);
  assert.equal(resolved.issues[0].cell,'C17');
  assert.equal(resolved.groups.length,0);
  sheet.getCell('G5').value=null;
  const noId=await readHours(Buffer.from(await wb.xlsx.writeBuffer()),'2026-12-15');
  assert.ok(noId.issues.some(i=>i.cell==='G5'));
  wb.addWorksheet('Hours');
  await assert.rejects(readHours(Buffer.from(await wb.xlsx.writeBuffer()),'2026-12-15'),/Do not combine/);
});

async function weeklyBook(rows:ExcelJS.CellValue[][],merchant=false) {
  const wb=new ExcelJS.Workbook();
  const sheet=wb.addWorksheet(merchant?'Weekly stores':'Weekly hours');
  sheet.getRow(7).values=[null,...(merchant?['Store Name','Shop ID']:['Brand Name','Brand ID','Shop ID','Store Name']),...WEEKDAYS];
  if (merchant) {
    sheet.getCell('C5').value=brands[0].brandName;
    sheet.getCell('G5').value=brands[0].brandId;
  }
  rows.forEach((row,i)=>{sheet.getRow(8+i).values=[null,...row];});
  return Buffer.from(await wb.xlsx.writeBuffer());
}
const normalWeek=[...Array(5).fill('09:00-18:00'),'08:00-14:00','Closed'];
async function planWeek(rows:ExcelJS.CellValue[][],merchant=false,ambiguous=new Set<string>()) {
  const parsed=await readWeekly(await weeklyBook(rows,merchant));
  return groupWeekly(resolveBrands(parsed,brands,shops),shops,ambiguous);
}

test('brand hours fill a partial store week in either order, including a Sunday with two shifts',async()=>{
  const exception=[null,null,shops[0].shopId,null,null,null,null,null,null,null,'08:00-13:00,15:00-20:00'];
  const base=[null,brands[0].brandId,'ALL',null,...normalWeek];
  for (const rows of [[base,exception],[exception,base]]) {
    const result=await planWeek(rows);
    assert.deepEqual(result.issues,[]);
    const stores=result.groups[0].shops;
    assert.equal(stores.length,2);
    assert.deepEqual(stores[0].week.slice(0,6).map(d=>d.hours),normalWeek.slice(0,6));
    assert.equal(stores[0].week[6].hours,exception[10]);
    assert.equal(stores[0].week[6].source,'exception');
    assert.equal(stores[1].week[6].hours,'CLOSED');
    assert.equal(stores[1].week[6].source,'brand');
  }
});
test('a blank week is skipped but a partial standalone week, duplicates, unsafe IDs and all closed are blocked',async()=>{
  const primary=[brands[0].brandName,null,'ALL',null,...normalWeek];
  const individual=[null,null,shops[0].shopId,null,...normalWeek];
  const ignored=await planWeek([primary,[null,null,shops[0].shopId,null]]);
  assert.equal(ignored.ignored,1);
  assert.equal(ignored.issues.length,0);
  for(const [rows,cell] of [
    [[individual.slice(0,10)],'L8'],[[primary.slice(0,6)],'H8'],[[primary,primary],'D9'],
    [[individual,individual],'D9'],[[[null,null,shops[0].shopId,null,...Array(7).fill('closed')]],'F8'],
    [[[null,null,Number(shops[0].shopId),null,...normalWeek]],'D8'],
    [[[null,null,shops[0].shopId,null,'10:00-16:00,14:00-21:00',...normalWeek.slice(1)]],'F8'],
    [[[null,null,shops[0].shopId,null,{formula:'1+1'},...normalWeek.slice(1)]],'F8'],
    [[[null,null,shops[0].shopId,'Wrong name',...normalWeek]],'E8'],
  ] as [ExcelJS.CellValue[][],string][]) {
    const result=await planWeek(rows);
    assert.ok(result.issues.some(i=>i.cell===cell),JSON.stringify(result.issues));
  }
  const bad=await planWeek([individual],false,new Set([shops[0].id]));
  assert.equal(bad.groups.length,0);assert.match(bad.issues[0].message,/ambiguous/);
});
test('weekly merchant files use only the chosen brand, preserve ID text and allow typed shifts with dropdowns',async()=>{
  const selected=shops.slice(0,2).map(s=>({...s,brand:brands[0]}));
  const bytes=await weeklyTemplate(selected,brands[0]);
  const wb=new ExcelJS.Workbook();
  await wb.xlsx.load(Uint8Array.from(bytes).buffer);
  const sheet=wb.getWorksheet('Weekly stores')!;
  assert.equal(sheet.getCell('G5').value,brands[0].brandId);
  assert.equal(sheet.getCell('C8').value,shops[0].shopId);
  assert.equal(sheet.getCell('C8').numFmt,'@');
  assert.equal(sheet.getCell('D8').dataValidation.type,'list');
  assert.notEqual(sheet.getCell('D8').dataValidation.showErrorMessage,true);
  normalWeek.forEach((v,i)=>sheet.getCell(8,i+4).value=v);
  const result=await readWeekly(Buffer.from(await wb.xlsx.writeBuffer()));
  assert.deepEqual(result.issues,[]);assert.equal(result.rows.length,1);assert.equal(result.ignored,1);
  const good=await planWeek([[shops[0].name,shops[0].shopId,...normalWeek]],true);
  assert.equal(good.groups[0].shops[0].week.length,7);
  for(const id of ['ALL',shops[2].shopId]) {
    const wrong=await planWeek([[null,id,...normalWeek]],true);
    assert.equal(wrong.groups.length,0);
    assert.ok(wrong.issues.some(i=>i.cell==='C8'));
  }
});
test('the four workbook examples are never processed, all completed rows parse when copied into the actual input sheet',async()=>{
  for(const weekly of [true,false]) for(const merchant of [true,false]) {
    const bytes=weekly?await weeklyTemplate(merchant?[{...shops[0],brand:brands[0]}]:undefined,merchant?brands[0]:undefined)
      :merchant?await merchantTemplate(brands[0],shops.slice(0,1)):await hoursTemplate();
    const wb=new ExcelJS.Workbook();
    await wb.xlsx.load(Uint8Array.from(bytes).buffer);
    const input=wb.worksheets[0],example=wb.getWorksheet('Completed example')!;
    assert.deepEqual(wb.worksheets.map(s=>s.name),[input.name,'Examples','Completed example']);
    assert.ok(example.getCell('B8').value);
    assert.ok([3,4,6].every(r=>!example.getRow(r).actualCellCount));
    const read=(v:Buffer)=>weekly?readWeekly(v):readHours(v,'2026-12-15');
    assert.equal((await read(bytes)).rows.length,0);
    if (weekly) await assert.rejects(readHours(bytes,'2026-12-15'));
    else await assert.rejects(readWeekly(bytes));
    if (merchant) for (const k of ['C5','G5']) input.getCell(k).value=example.getCell(k).value;
    for(let r=8;r<=example.rowCount;r++) for(let c=2;c<=example.columnCount;c++) input.getCell(r,c).value=example.getCell(r,c).value;
    const applied=await read(Buffer.from(await wb.xlsx.writeBuffer()));
    assert.deepEqual(applied.issues,[]);
    assert.equal(applied.rows.length,weekly?8:merchant?9:7);
  }
});
