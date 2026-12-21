import { dispatchWithTestApproval } from './helpers/hours-approval';
import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import * as ExcelJS from 'exceljs';
import { readFile, mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { parseBusinessHours } from '../src/tasks/business-hours';
import { groupHours, resolveBrands } from '../src/tasks/special-hours';
import { groupWeekly } from '../src/tasks/weekly-hours';
import { SpecialHoursService } from '../src/tasks/special-hours.service';

const source=join(__dirname,'../src/tasks/templates/business-hours.xlsx');
const brands=['North Market','Sun Pharmacy'].map((brandName,i)=>({
  id:'b'+i,brandName,brandId:'100000000000000000'+(i+1),application:{id:'app'+i,appId:'a'+i},country:'MX',
}));
const shops=['Central','Park','West'].map((name,i)=>({
  id:'s'+i,brandId:brands[i<2?0:1].id,name,shopId:'570000000000000000'+(i+1),
  appShopId:'store-'+i,brand:{applicationId:brands[i<2?0:1].application.id},
}));
const header=['Brand Name','Brand ID','Shop ID','Store Name','From','To','Hours','Second shift'];
const all=[brands[0].brandName,null,'ALL',null];
const store=[null,null,shops[0].shopId,null];
const sample=[
  [...all,'Monday','Friday','08:00-18:00'],
  [...all,'Saturday','Sunday','Closed'],
  [...store,'Sunday',null,'09:00-12:00','14:00-17:00'],
  [...all,'2030-12-01','2030-12-30','09:00-21:00'],
  [...store,'2030-12-24',null,'Closed'],
];
async function book(rows:ExcelJS.CellValue[][]) {
  const wb=new ExcelJS.Workbook();
  const sheet=wb.addWorksheet('Hours');
  sheet.getRow(7).values=[null,...header];
  rows.forEach((r,i)=>{sheet.getRow(8+i).values=[null,...r];});
  return Buffer.from(await wb.xlsx.writeBuffer());
}

test('one blank input sheet, two ignored reference tabs and a complete example with two brands',async()=>{
  const original=await readFile(source);
  const parsed=await parseBusinessHours(original);
  assert.equal(parsed.parts.length,0);
  assert.equal(parsed.issues.length,1);
  const wb=new ExcelJS.Workbook();
  await wb.xlsx.load(Uint8Array.from(original).buffer);
  assert.deepEqual(wb.worksheets.map(s=>s.name),['Hours','Examples','Completed example']);
  const [input,help,example]=wb.worksheets;
  assert.equal(input.getCell('H8').dataValidation.type,'list');
  assert.notEqual(input.getCell('H8').dataValidation.showErrorMessage,true);
  assert.equal(input.getCell('D8').numFmt,'@');
  assert.ok([3,4,5,6].every(r=>!example.getRow(r).actualCellCount));
  for (let i=8;i<=19;i++) for (let j=2;j<=9;j++) input.getCell(i,j).value=example.getCell(i,j).value;
  help.getCell('D8').value='ALL';
  example.getRow(8).values=[null,'Invalid','Invalid','ALL','Invalid'];
  const real=await parseBusinessHours(Buffer.from(await wb.xlsx.writeBuffer()),'2026-12-15');
  assert.deepEqual(real.issues,[]);
  assert.equal(real.parts.length,2);
  for (const part of real.parts) {
    const plan='weekly' in part?groupWeekly(resolveBrands(part,brands,shops),shops,new Set())
      :groupHours(resolveBrands(part,brands,shops),shops,new Set());
    assert.deepEqual(plan.issues,[]);
    assert.equal(plan.groups.length,2);
  }
  const extra=wb.addWorksheet('Second input');
  await assert.rejects(parseBusinessHours(Buffer.from(await wb.xlsx.writeBuffer())),/Hours sheet/);
  wb.removeWorksheet(extra.id);
  wb.removeWorksheet(input.id);
  await assert.rejects(parseBusinessHours(Buffer.from(await wb.xlsx.writeBuffer())),/eight headers/);
});

test('disjoint weekday spans, individual exceptions, dates and source rows work together',async()=>{
  const parsed=await parseBusinessHours(await book([...sample,[...store,null,null,'No change']]),'2026-12-15');
  assert.equal(parsed.ignored,1);
  assert.deepEqual(parsed.issues,[]);
  const [week,date]=parsed.parts;
  assert.ok('weekly' in week && !('weekly' in date));
  const regular=groupWeekly(resolveBrands(week,brands,shops),shops,new Set());
  assert.deepEqual(regular.issues,[]);
  const [central,park]=regular.groups[0].shops;
  assert.deepEqual(central.week.map(d=>d.sourceRow),[8,8,8,8,8,9,10]);
  assert.equal(central.week[6].source,'exception');
  assert.equal(central.week[6].hours,'09:00-12:00,14:00-17:00');
  assert.equal(park.week[6].hours,'CLOSED');
  const special=groupHours(resolveBrands(date,brands,shops),shops,new Set());
  assert.deepEqual(special.issues,[]);
  assert.equal(special.groups[0].shops[0].periods[1].hours,'CLOSED');
  assert.equal(special.groups[0].shops[1].periods.length,1);
});

test('the unified parser refuses incomplete weeks, duplicate days, mixed ranges, formulas and incorrect shifts',async()=>{
  const invalid=await parseBusinessHours(await book([
    [...store,'Monday','2030-12-24','08:00-15:00'],
    [...store,'Friday','Monday','08:00-15:00'],
    [...store,'2030-01-02',null,'Closed','15:00-19:00'],
    [...store,'2030-01-02',null,'09:00-13:00','12:00-15:00'],
    [...store,'2030-01-04',null,null],
    [...store,{formula:'TODAY()'},null,'08:00-17:00'],
    [null,null,Number(shops[0].shopId),null,'Monday','Sunday','Open 24 hours'],
  ]),'2026-12-15');
  assert.deepEqual(invalid.issues.map(i=>i.cell),['G8','G9','I10','I11','H12','F13','D14']);
  assert.deepEqual(invalid.parts,[]);
  for(const rows of [[sample[0]],[sample[0],sample[1],sample[0]]]){
    const {parts}=await parseBusinessHours(await book(rows));
    assert.ok('weekly' in parts[0]);
    assert.equal(groupWeekly(resolveBrands(parts[0],brands,shops),shops,new Set()).issues.length,1);
  }
});

test('the pilot has an independent task type and rechecks permissions and switches before creating distinct jobs',async()=>{
  const cwd=process.cwd(),temp=await mkdtemp(join(tmpdir(),'hours-one-sheet-'));
  let weeklyLive=false, deny=false;
  const configs={get:(k:string)=>k==='BULK_SPECIAL_HOURS_LIVE'||weeklyLive?'true':'false', getOrThrow:()=>'cd'.repeat(32)};
  const types={assertTaskTypeAccess:async(id:string)=>{
    if(deny)throw new Error('No pilot access');
    return {id,sectionId:'section',stepDefinitions:[{id:'step-'+id,executionType:'automatic',handler:{name:id==='pilot'?'schedule_update_business_hours':id==='regular'?'schedule_update_permanent':'schedule_update_dates'}}],
      formFields:[{id:id+'-brand',tipo:'select_brand'},{id:id+'-excel',tipo:'file',label:'Excel File'}]};
  }};
  const tx={$executeRaw:async()=>1,taskShop:{findFirst:async()=>null}};
  const db={
    brand:{findMany:async()=>brands}, shop:{findMany:async()=>shops},task:{count:async()=>0},
    $transaction:async(fn:any)=>fn(tx),
  };
  const jobs:string[]=[];
  const persist={persistTask:async(_tx:unknown,type:any,dto:any,_user:string,_brand:string,_ids:string[],id:string)=>{
    assert.equal(type.id,dto.taskTypeId);
    assert.equal(dto.formValues[1].formFieldId,type.id+'-excel');
    jobs.push(type.id);
    return {created:{id},onboarding:{blockedByBrand:false}};
  }};
  const engine={advanceTask:async()=>true};
  const service=new SpecialHoursService(db as never,types as never,persist as never,engine as never,configs as never);
  const user={id:'user',roles:[]} as never;
  const file={originalname:'Business hours.xlsx',buffer:await book(sample)} as Express.Multer.File;
  try {
    process.chdir(temp);
    const workbook=new ExcelJS.Workbook();
    await workbook.xlsx.load(Uint8Array.from(await service.template('pilot',user)).buffer);
    assert.equal(workbook.getWorksheet('Hours')?.getCell('F7').value,'Start Date or Weekday');
    for(const id of ['regular','dates']) await assert.rejects(service.template(id,user),/does not support/);
    const preview=await service.preview('pilot',user,file);
    assert.equal(preview.errors,0);assert.equal(preview.live,false);assert.equal(preview.confirmation,null);
    assert.deepEqual(preview.groups.map(g=>g.weekly),[true,false]);
    assert.equal(JSON.stringify(preview).includes('appShopId'),false);
    weeklyLive=true;
    const token=(await service.preview('pilot',user,file)).confirmation!;
    deny=true;await assert.rejects(dispatchWithTestApproval(service,'pilot',user,file,token),/No pilot access/);
    deny=false;
    await assert.rejects(dispatchWithTestApproval(service,'regular',user,file,token),/does not support/);
    assert.equal(jobs.length,0);
    const invalid=await service.preview('pilot',user,{...file,buffer:await book([...sample,sample[0]])});
    assert.ok(invalid.errors>0);assert.equal(invalid.confirmation,null);
    const response=await dispatchWithTestApproval(service,'pilot',user,file,token);
    assert.equal(new Set(response.tasks.map(t=>t.id)).size,2);
    assert.deepEqual(jobs,['pilot','pilot']);
    assert.deepEqual(response.tasks.map(t=>t.weekly),[true,false]);
  }finally{process.chdir(cwd);await rm(temp,{force:true,recursive:true});}
});

test('absent Shop IDs are skipped without masking access, data or format errors or creating empty tasks',async()=>{
  const unknown='5999999999999999999', restricted='5888888888888888888';
  const absent=[null,null,unknown,null];
  const valid=[...store,'2030-12-27',null,'Closed'];
  const skipped=[...absent,'2030-12-24',null,'Closed'];
  const skippedWeek=[...absent,'Monday',null,'08:00-13:00'];
  let appeared=false;
  const types={assertTaskTypeAccess:async()=>({stepDefinitions:[{executionType:'automatic',handler:{name:'schedule_update_business_hours'}}],
    formFields:[{id:'brand',tipo:'select_brand'},{id:'excel',tipo:'file',label:'Excel File'}]})};
  const db={brand:{findMany:async()=>brands},shop:{findMany:async({where}:any)=>{
    if(where.shopId) return [{shopId:restricted}];
    if(where.appShopId) return [];
    return appeared?[shops[0],{...shops[1],shopId:unknown}]:[shops[0]];
  }}};
  const service=new SpecialHoursService(db as never,types as never,{} as never,{} as never,
    {get:(key:string)=>key==='BULK_SPECIAL_HOURS_LIVE'?'true':'false',getOrThrow:()=>'ab'.repeat(32)} as never);
  const user={id:'user',roles:[]} as never;
  const file=async(rows:ExcelJS.CellValue[][])=>({originalname:'changes.xlsx',buffer:await book(rows)} as Express.Multer.File);
  const mixed=await file([skipped,valid,skippedWeek]);
  const preview=await service.preview('pilot',user,mixed);
  assert.equal(preview.errors,0);assert.equal(preview.ignored,0);
  assert.deepEqual(preview.skippedShops,[{cell:'D8',shopId:unknown},{cell:'D10',shopId:unknown}]);
  assert.ok(preview.confirmation);
  assert.deepEqual(preview.groups.map(g=>g.shops.map(s=>s.shopId)),[[shops[0].shopId]]);
  const empty=await service.preview('pilot',user,await file([skipped,skippedWeek]));
  assert.equal(empty.errors,0);assert.equal(empty.groups.length,0);
  assert.equal(empty.skippedShops.length,2);assert.equal(empty.live,false);assert.equal(empty.confirmation,null);
  const invalid=await service.preview('pilot',user,await file([
    skipped,valid,[null,null,restricted,null,'2030-12-28',null,'Closed'],
    [null,null,'123',null,'2030-12-28',null,'Closed'],[...store,'2030-12-30',null,'Wrong hours']
  ]));
  assert.equal(invalid.confirmation,null);
  assert.deepEqual(invalid.issues.map(i=>i.cell).sort(),['D10','D11','H12']);
  assert.deepEqual(invalid.skippedShops,[{cell:'D8',shopId:unknown}]);
  appeared=true;
  await assert.rejects(dispatchWithTestApproval(service,'pilot',user,mixed,preview.confirmation),/expired/);
});
