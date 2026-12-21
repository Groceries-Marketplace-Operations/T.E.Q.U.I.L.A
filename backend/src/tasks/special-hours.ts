import { BadRequestException } from '@nestjs/common';
import * as ExcelJS from 'exceljs';
import { inspectXlsxArchive } from './create-stores-completion';
import { minutesToHHMM, parseScheduleString } from '../queue/handlers/didi-food.util';

export const HOURS_SHOP_LIMIT = 20000;
export const HOURS_FILE_LIMIT = 5 * 1024 * 1024;
export const MAX_DAYS = 366;
const HEADER = 7;
const COLUMNS = ['Brand Name', 'Brand ID', 'Shop ID', 'Store Name', 'Start Date', 'End Date', 'Hours'];
const MAX_PERIODS = 100000;
const DAY = 86400000;
export type Issue = { cell: string; message: string };
export type HoursChange = { date:string; hours:string };
export type DateRange = { start:string; end:string };
export type ScheduleTarget = {
  row:number; merchant?:boolean; brand:string; brandId:string; shopId:string; name:string;
};
export type HoursRow = DateRange & ScheduleTarget & {hours:string};
export type HoursBrand = {
  id:string; brandId:string; brandName:string; country:string;
  application:{id:string; appId:string};
};
export type HoursShop = {
  id:string; brandId:string; shopId:string; appShopId:string; name:string | null;
};
type Period = DateRange & {hours:string; sourceRow:number; source:'brand'|'shop'|'exception'};
export type HoursGroup = {brand:HoursBrand; shops:(HoursShop & {periods:Period[]})[]};
export type ParsedSchedule<T extends ScheduleTarget> = {merchant?:boolean; issues:Issue[]; rows:T[]; ignored:number};
export type Parsed = ParsedSchedule<HoursRow>;

const key = (s:string) => s.trim().normalize('NFC').toLowerCase();
const blank = (v:unknown) => v == null || (typeof v === 'string' && !v.trim());
const dayNumber = (iso:string) => Date.parse(iso) / DAY;
const isoDate = (day:number) => new Date(day * DAY).toISOString().slice(0,10);
const days = (p:DateRange) => dayNumber(p.end) - dayNumber(p.start) + 1;
export const todayInMexico = (date=new Date()) => new Intl.DateTimeFormat('sv-SE',{timeZone:'America/Mexico_City'}).format(date);

export function text(cell:ExcelJS.Cell) {
  const v = cell.value;
  if (blank(v)) return '';
  if (typeof v !== 'string' || v.length > 350) throw new Error('Paste plain text. Keep all ID digits and avoid formulas.');
  return v.trim();
}

export function calendarDate(value:ExcelJS.CellValue):string {
  if (value instanceof Date && isFinite(value.getTime()) && value.getTime() % DAY === 0) {
    value = value.toISOString().slice(0,10);
  }
  const iso = typeof value === 'string' ? value.trim() : '';
  if (!/^\d{4}-\d\d-\d\d$/.test(iso) || !isFinite(Date.parse(iso)) || isoDate(dayNumber(iso)) !== iso) {
    throw new Error('Enter a valid Excel date or use YYYY-MM-DD.');
  }
  return iso;
}

export function rangeError(start:string, end:string, today:string) {
  if (start < today) return 'Start Date is in the past. Check the year.';
  if (end < start) return 'End Date must be on or after Start Date.';
  if (days({start,end}) > MAX_DAYS) return 'Use up to 366 days per store in one file.';
  return '';
}

export function normalizeHours(input:string) {
  if (/^open 24 hours$/i.test(input.trim())) return '00:00-24:00';
  if (/^closed$/i.test(input.trim())) return 'CLOSED';
  if (input.length > 200) throw new Error('Hours are too long.');
  const ranges = parseScheduleString(input).sort((a,b)=>a.begin-b.begin);
  if (ranges.some((r,i)=>r.end<=r.begin || (i>0 && ranges[i-1].end>r.begin))) {
    throw new Error('Overlapping shifts or overnight hours. Use 24:00 for midnight.');
  }
  return ranges.map(r=>minutesToHHMM(r.begin)+'-'+minutesToHHMM(r.end)).join(',');
}

const MERCHANT_COLUMNS = ['Store Name','Shop ID','Start Date','End Date','Change','Open 1','Close 1','Open 2','Close 2'];

function localTime(cell:ExcelJS.Cell, date1904:boolean) {
  const value = cell.value;
  if (typeof value==='string') return value.trim();
  // Excel may store a time pasted into a text-formatted cell as a fraction of one day.
  const fraction = value instanceof Date
    ? (value.getTime() - Date.parse(date1904?'1904-01-01':'1899-12-30')) / DAY : value;
  if (typeof fraction!=='number' || fraction<0 || fraction>1) throw new Error('Invalid time');
  const minutes = Math.round(fraction*1440);
  if (Math.abs(minutes-fraction*1440)>0.00001) throw new Error('Include hours and minutes only');
  return minutesToHHMM(minutes);
}

function readMerchant(sheet:ExcelJS.Worksheet,today:string):Parsed {
  if (sheet.state!=='visible' || MERCHANT_COLUMNS.some((title,i)=>key(String(sheet.getCell(HEADER,i+2).value))!==key(title))) {
    throw new BadRequestException('Keep the original nine headers on row 7 of the Stores sheet.');
  }
  if (sheet.rowCount>HEADER+HOURS_SHOP_LIMIT || sheet.columnCount>256) throw new BadRequestException('Use up to 20,000 rows.');
  const rows:HoursRow[] = [];
  const issues:Issue[] = [];
  const issue = (cell:ExcelJS.Cell,message:string)=>issues.push({cell:cell.address,message});
  const field = (cell:ExcelJS.Cell)=>{
    try {return text(cell);}
    catch(error) {issue(cell,(error as Error).message);return '';}
  };
  const brand = field(sheet.getCell('C5'));
  const brandId = field(sheet.getCell('G5'));
  if (!/^\d+$/.test(brandId)) issue(sheet.getCell('G5'),'Keep the Brand ID from your original file. Ask your contact for a prefilled template.');
  let ignored=0;
  sheet.eachRow((row,index)=>{
    if (index<HEADER) return;
    let populated=false;
    row.eachCell((cell,col)=>{
      if (blank(cell.value)) return;
      populated=true;
      if (col<2 || col>10) issue(cell,'Use only the original columns B through J.');
    });
    if (!populated || index===HEADER) return;
    const before=issues.length;
    const action=key(field(row.getCell(6)));
    const times=[7,8,9,10].map(n=>row.getCell(n));
    const anyTime=times.some(c=>!blank(c.value));
    if (!action || action==='no change') {
      if (anyTime) issue(row.getCell(6),'Choose Special hours to apply the times or clear all four time cells.');
      else ignored++;
      return;
    }
    const name=field(row.getCell(2)),shopId=field(row.getCell(3));
    if (!/^\d{19}$/.test(shopId)) issue(row.getCell(3),'Use the original 19-digit Shop ID. This file only accepts individual stores.');
    const dateAt=(col:number)=>{
      const cell=row.getCell(col);
      try { return calendarDate(cell.value); }
      catch(error) { issue(cell,(error as Error).message);return ''; }
    };
    const start=dateAt(4);
    const end=blank(row.getCell(5).value)?start:dateAt(5);
    if (start && end) {
      const error=rangeError(start,end,today);
      if (error) issue(row.getCell(start<today?4:5),error);
    }
    let hours='';
    if (action==='closed' || action==='open 24 hours') {
      if (anyTime) issue(row.getCell(6),'Clear all four times for Closed or Open 24 hours.');
      hours=action==='closed'?'CLOSED':'00:00-24:00';
    } else if (action==='special hours') {
      const two = times.slice(2).some(c=>!blank(c.value));
      const required = times.slice(0,two?4:2);
      const missing = required.find(c=>blank(c.value));
      if (missing) issue(missing,'Enter both opening and closing times for each shift.');
      else {
        try {
          const [a,b,c,d]=required.map(cell=>localTime(cell,!!sheet.workbook.properties.date1904));
          hours=normalizeHours(a+'-'+b+(two?','+c+'-'+d:''));
        } catch {
          issue(row.getCell(7),'Use HH:MM. Shifts must not overlap. Split overnight hours across two dates.');
        }
      }
    } else issue(row.getCell(6),'Select Special hours, Closed, Open 24 hours or No change.');
    if (before===issues.length) rows.push({row:index,merchant:true,brand,brandId,shopId,name,start,end,hours});
  });
  if (!rows.length && !issues.length) issues.push({cell:'F8',message:'No changes selected. Choose a change for at least one store.'});
  return {rows,issues,ignored,merchant:true};
}

export async function openHoursWorkbook(content:Buffer) {
  if (!content?.length || content.length>HOURS_FILE_LIMIT) throw new BadRequestException('Upload an .xlsx file up to 5 MB.');
  const workbook = new ExcelJS.Workbook();
  try {
    inspectXlsxArchive(content,{rows:HOURS_SHOP_LIMIT+HEADER, cells:12*(HOURS_SHOP_LIMIT+HEADER)});
    await workbook.xlsx.load(Uint8Array.from(content).buffer);
  } catch {
    throw new BadRequestException('Cannot read this workbook. Use the .xlsx template without macros or split large files.');
  }
  return workbook;
}

export async function readHours(content:Buffer,today:string):Promise<Parsed> {
  return readSpecialWorkbook(await openHoursWorkbook(content),today);
}

export function readSpecialWorkbook(workbook:ExcelJS.Workbook,today:string):Parsed {
  const merchant=workbook.getWorksheet('Stores');
  if (merchant) {
    if (workbook.worksheets.some(tab=>!['Stores','Examples','Completed example'].includes(tab.name))) {
      throw new BadRequestException('Use one merchant workbook at a time. Do not combine Stores with the internal Hours sheet.');
    }
    return readMerchant(merchant,today);
  }
  const sheet = workbook.getWorksheet('Hours');
  if (!sheet || sheet.state!=='visible' || COLUMNS.some((title,i)=>key(String(sheet.getCell(HEADER,i+2).value))!==key(title))) {
    throw new BadRequestException('Download the current template and keep the original headers on row 7 of the Hours sheet.');
  }
  if (workbook.worksheets.some(tab=>!['Hours','Examples','Completed example'].includes(tab.name))) {
    throw new BadRequestException('Use the Hours sheet for all brands. Only Examples and Completed example are allowed as reference sheets.');
  }
  if (sheet.rowCount>HEADER+HOURS_SHOP_LIMIT || sheet.columnCount>256) {
    throw new BadRequestException('Use up to 20,000 rows in the original template.');
  }
  const issues:Issue[] = [];
  const rows:HoursRow[] = [];
  let ignored = 0;
  const report = (cell:ExcelJS.Cell,message:string)=>issues.push({cell:cell.address,message});
  sheet.eachRow((row,index)=>{
    if (index<HEADER) return;
    let populated = false;
    row.eachCell((cell,col)=>{
      if (blank(cell.value)) return;
      populated = true;
      if (col<2 || col>8) report(cell,'Use columns B through H. Add another row for a different period.');
    });
    if (index===HEADER || !populated) return;
    if (blank(row.getCell(8).value)) { ignored++; return; }
    const before = issues.length;
    const [brand,brandId,rawId,name] = [2,3,4,5].map(col=>{
      const cell = row.getCell(col);
      try { return text(cell); }
      catch (error) { report(cell,(error as Error).message); return ''; }
    });
    const shopId = key(rawId)==='all' ? 'ALL' : rawId;
    if (brandId && !/^\d+$/.test(brandId)) report(row.getCell(3),'Paste the full Brand ID as text.');
    if (shopId==='ALL') {
      if (!brand && !brandId) report(row.getCell(2),'Enter the Brand Name or Brand ID to use ALL.');
      if (name) report(row.getCell(5),'Leave Store Name blank when using ALL.');
    } else if (!/^\d{19}$/.test(shopId) && (rawId || blank(row.getCell(4).value))) {
      report(row.getCell(4),'Enter the 19-digit Shop ID as text, or ALL for the entire brand.');
    }
    const dateAt = (col:number)=>{
      const cell = row.getCell(col);
      try { return calendarDate(cell.value); }
      catch (e) { report(cell,(e as Error).message); return ''; }
    };
    const start = dateAt(6);
    const end = blank(row.getCell(7).value) ? start : dateAt(7);
    if (start && end) {
      const msg = rangeError(start,end,today);
      if (msg) report(row.getCell(start<today ? 6 : 7), msg);
    }
    let hours = '';
    try { hours = normalizeHours(text(row.getCell(8))); }
    catch { report(row.getCell(8),'Use 08:00-18:00 or CLOSED. Separate shifts with commas. Shifts cannot overlap or cross midnight.'); }
    if (issues.length===before) rows.push({row:index,brand,brandId,shopId,name,start,end,hours});
  });
  if (!issues.length && !rows.length) issues.push({cell:'H8',message:'Enter hours or CLOSED for at least one row.'});
  return {issues,rows,ignored};
}

// Only explicit ALL rows can expand to a brand. An individual Shop ID is globally unique.
export function resolveBrands<T extends ScheduleTarget>(parsed:ParsedSchedule<T>, brands:HoursBrand[], shops:HoursShop[] = []) {
  const issues = [...parsed.issues];
  const byName = new Map<string,HoursBrand|null>();
  const byId = new Map(brands.map(b=>[b.brandId,b]));
  const authorized = new Map(brands.map(b=>[b.id,b]));
  const shopBrands = new Map(shops.map(s=>[s.shopId,s.brandId]));
  for (const brand of brands) {
    const name = key(brand.brandName);
    byName.set(name,byName.has(name) ? null : brand);
  }
  const rows:{row:T; brand:HoursBrand}[] = [];
  for (const row of parsed.rows) {
    const all = row.shopId==='ALL';
    const brand = all ? (row.brandId ? byId.get(row.brandId) : byName.get(key(row.brand)))
      : authorized.get(shopBrands.get(row.shopId) ?? '');
    if (!brand) {
      issues.push({cell:(row.merchant?'C':!all?'D':row.brandId?'C':'B')+row.row,
        message:!all ? 'Shop ID is unavailable. Check the full ID, store status and brand integration.' :
          brand===null ? 'This brand name matches multiple brands. Enter the Brand ID.' :
          'Brand unavailable. Check the brand name or ID and its linked application.'});
    } else if (row.brandId && row.brandId!==brand.brandId) {
      issues.push({cell:'C'+row.row,message:'Brand ID does not match this store.'});
    } else if (row.brand && key(row.brand)!==key(brand.brandName)) {
      issues.push({cell:row.merchant?'C5':'B'+row.row,message:'Brand Name does not match the supplied ID.'});
    } else {
      rows.push({row,brand});
    }
  }
  return {rows,issues,ignored:parsed.ignored};
}

function checkPeriods(rows:HoursRow[],issues:Issue[]) {
  rows.sort((a,b)=>a.start.localeCompare(b.start) || a.row-b.row);
  for (let i=1; i<rows.length; i++) {
    if (rows[i].start<=rows[i-1].end) {
      issues.push({cell:(rows[i].merchant?'D':'F')+rows[i].row,message:'Dates overlap with row '+rows[i-1].row+' for the same target. Adjust the dates or combine the rows.'});
      return false;
    }
  }
  return true;
}

// Split only at period boundaries, so a month-long brand schedule remains a single period per store.
function effectivePeriods(brand:HoursRow[],store:HoursRow[]):Period[] {
  const limits = new Set<number>();
  for (const row of [...brand,...store]) {
    limits.add(dayNumber(row.start));
    limits.add(dayNumber(row.end)+1);
  }
  const points = [...limits].sort((a,b)=>a-b);
  const out:Period[] = [];
  let b=0, s=0;
  for (let i=0; i<points.length-1; i++) {
    const start = isoDate(points[i]);
    while (b<brand.length && brand[b].end<start) b++;
    while (s<store.length && store[s].end<start) s++;
    const base = brand[b]?.start<=start ? brand[b] : undefined;
    const special = store[s]?.start<=start ? store[s] : undefined;
    const selected = special ?? base;
    if (!selected) continue;
    const source = special ? (base ? 'exception' : 'shop') : 'brand';
    const last = out[out.length-1];
    const end = isoDate(points[i+1]-1);
    if (last && last.sourceRow===selected.row && last.source===source && dayNumber(last.end)+1===points[i]) {
      last.end=end;
    } else {
      out.push({start,end,hours:selected.hours,source,sourceRow:selected.row});
    }
  }
  return out;
}

// Expand only for the current store, immediately before building DiDi's daily overrides.
export function expandPeriods(periods:Period[]):HoursChange[] {
  const changes:HoursChange[] = [];
  for (const p of periods) {
    const start=dayNumber(calendarDate(p.start)), end=dayNumber(calendarDate(p.end));
    if (start>end || changes.length + end-start+1>MAX_DAYS) throw new Error('Invalid date range.');
    for (let d=start;d<=end;d++) changes.push({date:isoDate(d),hours:p.hours});
  }
  return changes;
}

export function scheduleScopes<T extends ScheduleTarget>(parsed:ReturnType<typeof resolveBrands<T>>, shops:HoursShop[]) {
  const issues = [...parsed.issues];
  const index = new Map(shops.map(s=>[s.shopId,s]));
  const byBrand = new Map<string,HoursShop[]>();
  for (const shop of shops) {
    const list = byBrand.get(shop.brandId) ?? [];
    list.push(shop);
    byBrand.set(shop.brandId,list);
  }
  type Scope = {brand:HoursBrand; all:T[]; stores:Map<string,T[]>};
  const scopes = new Map<string,Scope>();
  for (const {row,brand} of parsed.rows) {
    const scope:Scope = scopes.get(brand.id) ?? {brand,all:[],stores:new Map()};
    scopes.set(brand.id,scope);
    if (row.shopId==='ALL') {
      scope.all.push(row);
      continue;
    }
    const shop = index.get(row.shopId);
    if (!shop || shop.brandId!==brand.id) {
      issues.push({cell:(row.merchant?'C':'D')+row.row,message:'This store does not belong to the brand.'});
      continue;
    }
    if (row.name && key(row.name)!==key(shop.name ?? '')) {
      issues.push({cell:(row.merchant?'B':'E')+row.row,message:'Store Name does not match the Shop ID.'});
      continue;
    }
    const rules = scope.stores.get(row.shopId) ?? [];
    rules.push(row);
    scope.stores.set(row.shopId,rules);
  }
  return {issues,byBrand,scopes,index};
}

export function invalidShop(shop:HoursShop, ambiguous:Set<string>) {
  return !shop.appShopId.trim() || shop.appShopId.trim()!==shop.appShopId || !/^\d{19}$/.test(shop.shopId) || ambiguous.has(shop.id);
}

export function groupHours(parsed:ReturnType<typeof resolveBrands<HoursRow>>, shops:HoursShop[], ambiguous:Set<string>) {
  const {issues,byBrand,scopes,index}=scheduleScopes(parsed,shops);
  const groups:HoursGroup[] = [];
  let total=0, storeCount=0;
  for (const {brand,all,stores} of scopes.values()) {
    if (!checkPeriods(all,issues)) continue;
    const targets = all.length ? byBrand.get(brand.id) ?? [] : [...stores.keys()].map(id=>index.get(id)!);
    if (!targets.length) {
      if (all.length) issues.push({cell:'D'+all[0].row,message:'No integrated or online stores belong to this brand.'});
      continue;
    }
    const base = effectivePeriods(all,[]);
    const count = base.reduce((n,p)=>n+days(p),0);
    if (count>MAX_DAYS) {
      issues.push({cell:'G'+all[0].row,message:'Use up to 366 days per store in one file.'});
      continue;
    }
    const group:HoursGroup = {brand,shops:[]};
    for (const shop of targets) {
      const rules = stores.get(shop.shopId) ?? [];
      const row = (rules[0] ?? all[0]).row;
      if (invalidShop(shop,ambiguous)) {
        issues.push({cell:(rules[0]?.merchant?'C':'D')+row,message:'The integration for Shop ID '+shop.shopId+' is missing or ambiguous. Check the store catalog.'});
        continue;
      }
      if (!checkPeriods(rules,issues)) continue;
      const periods = rules.length ? effectivePeriods(all,rules) : base;
      if (rules.length && periods.reduce((n,p)=>n+days(p),0)>MAX_DAYS) {
        issues.push({cell:(rules[0]?.merchant?'E':'G')+row,message:'Use up to 366 days per store in one file.'});
        continue;
      }
      total+=periods.length;
      if (++storeCount>HOURS_SHOP_LIMIT || total>MAX_PERIODS) {
        throw new BadRequestException('Split the file into batches of up to 20,000 stores and 100,000 resulting store periods.');
      }
      group.shops.push({...shop,periods});
    }
    if (group.shops.length) groups.push(group);
  }
  return {groups,issues,ignored:parsed.ignored};
}
