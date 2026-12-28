import { readFile, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import { storeRead } from '../../shops/didi-read-budget';
import { decrypt } from '../../common/crypto.util';
import { calendarDate, HoursChange, HoursGroup, normalizeHours, expandPeriods, todayInMexico } from '../../tasks/special-hours';
import { localHoursSimulation, SIMULATED_HOURS_PREFIX } from '../../tasks/business-hours-schedule';
import type { WeeklyGroup, WeekDay } from '../../tasks/weekly-hours';
import type { HandlerContext } from '../handler.processor';
import { BATCH_SIZE, COOLDOWN_BATCH_MS, DIDI_BASE, getAuthToken, parseJsonKeepingIds, sleep } from './didi-food.util';

const DETAIL_RETRY_MS = 61_000;

type Holiday = {bizHoliday: string; restAllDay: boolean; bizTime: Array<{begin:string;end:string}>};
function holiday(change: HoursChange): Holiday {
  const restAllDay = change.hours === 'CLOSED';
  return {
    bizHoliday:calendarDate(change.date), restAllDay,
    bizTime:restAllDay ? [] : normalizeHours(change.hours).split(',').map(range=>{
      const [begin,end] = range.split('-');
      return {begin,end};
    }),
  };
}

function existingHoliday(value: unknown): Holiday {
  if (!value || typeof value !== 'object') throw new Error('Invalid special date');
  const item = value as Record<string,unknown>;
  const date = calendarDate(String(item.bizHoliday ?? item.biz_holiday));
  const closed = item.restAllDay ?? item.rest_all_day;
  if (closed === true || closed === 1) return holiday({date,hours:'CLOSED'});
  const times = item.bizTime ?? item.biz_time;
  if ((closed !== false && closed !== 0) || !Array.isArray(times) || !times.length) throw new Error('Invalid opening hours');
  return holiday({date,hours:times.map(t=>t.begin+'-'+t.end).join(',')});
}

export function mergeHolidays(existing: unknown, changes: HoursChange[]) {
  if (!Array.isArray(existing)) throw new Error('Missing special hours calendar');
  const calendar = new Map<string,Holiday>();
  for (const entry of existing) {
    const item = existingHoliday(entry);
    if (calendar.has(item.bizHoliday)) throw new Error('Duplicate dates in the existing calendar');
    calendar.set(item.bizHoliday,item);
  }
  let changed = false;
  for (const change of changes) {
    const item = holiday(change);
    if (JSON.stringify(calendar.get(change.date)) !== JSON.stringify(item)) changed = true;
    calendar.set(change.date,item);
  }
  return {changed, overrides:[...calendar.values()].sort((a,b)=>a.bizHoliday.localeCompare(b.bizHoliday))};
}

export function weeklyGroups(week:WeekDay[]) {
  if (week.length!==7) throw new Error('Incomplete week');
  const groups=new Map<string,{bizDay:number[];bizTime:{begin:string;end:string}[]}>();
  for (const [i,day] of week.entries()) {
    const hours=normalizeHours(day.hours);
    if (hours==='CLOSED') continue;
    const current=groups.get(hours);
    if (current) current.bizDay.push(i+1);
    else groups.set(hours,{bizDay:[i+1],bizTime:hours.split(',').map(v=>{
      const [begin,end]=v.split('-');
      return {begin,end};
    })});
  }
  if (!groups.size) throw new Error('At least one weekday must be open');
  return [...groups.values()];
}

function matchesWeek(current:unknown,week:WeekDay[]) {
  if (!Array.isArray(current)) return false;
  const existing=Array<string>(7).fill('CLOSED');
  try {
    for (const group of current) {
      const days=group?.bizDay ?? group?.biz_day;
      const ranges=group?.bizTime ?? group?.biz_time;
      if (!Array.isArray(days) || !Array.isArray(ranges) || !ranges.length) return false;
      const hours=normalizeHours(ranges.map(t=>t.begin+'-'+t.end).join(','));
      for (const day of days) {
        if (!Number.isInteger(day) || day<1 || day>7 || existing[day-1]!=='CLOSED') return false;
        existing[day-1]=hours;
      }
    }
    return existing.every((v,i)=>v===week[i].hours);
  } catch { return false; }
}

export async function runSpecialHours(ctx: HandlerContext, filename: string, expectedWeekly?: boolean) {
  const simulation = filename === SIMULATED_HOURS_PREFIX + ctx.taskId + '.enc';
  if (!simulation && filename !== 'horarios-' + ctx.taskId + '.enc') {
    throw new Error('The task scope changed. Review the stores again.');
  }
  const path = join(process.cwd(),'uploads','.special-hours',filename);
  try {
    if (!ctx.hoursScopeValid) throw new Error('The task scope changed. Review the stores again.');
    return await applyHours(ctx,path,simulation,expectedWeekly);
  } catch (err) {
    if (ctx.isLastAttempt) await unlink(path).catch(()=>undefined);
    throw err;
  }
}

async function claimHoursFile(path:string) {
  try { await unlink(path); }
  catch { throw new Error('Could not claim this hours task. Check its status before uploading again.'); }
}

async function applyHours(ctx: HandlerContext, path: string, simulation: boolean, expectedWeekly?: boolean) {
  let group: (HoursGroup | WeeklyGroup) & {simulation?:true;scheduleAt?:string;timeZone?:string};
  try {
    group = JSON.parse(decrypt(await readFile(path,'utf8'),process.env.APP_SECRET_ENCRYPTION_KEY ?? ''));
  } catch {
    throw new Error('Could not open the verified business hours file. Upload the workbook again.');
  }
  // Only the authenticated payload selects which kind of change this job can send.
  const mismatch = new Error('The workbook does not match this hours task.');
  if (!group || typeof group !== 'object' || !group.brand || !Array.isArray(group.shops)) throw mismatch;
  // The filename, authenticated payload and worker must all agree. A delayed
  // simulation can never become a live request after a configuration change.
  if (simulation !== (group.simulation === true) || (simulation && !localHoursSimulation())) throw mismatch;
  if (group.scheduleAt !== undefined && !(Date.parse(group.scheduleAt) <= Date.now())) {
    throw new Error('The scheduled execution time has not arrived.');
  }
  if ('weekly' in group && group.weekly !== true) throw mismatch;
  const weekly = 'weekly' in group;
  if ((expectedWeekly !== undefined && weekly !== expectedWeekly) ||
      group.shops.some(shop => !shop || typeof shop !== 'object' || (weekly
        ? !('week' in shop) || !Array.isArray(shop.week) || 'periods' in shop
        : !('periods' in shop) || !Array.isArray(shop.periods) || 'week' in shop))) throw mismatch;
  const flag = weekly ? process.env.BULK_PERMANENT_HOURS_LIVE : process.env.BULK_SPECIAL_HOURS_LIVE;
  if (!simulation && (flag !== 'true' || process.env.BULK_HOURS_SIMULATION === 'true')) {
    throw new Error('Multi-brand hours updates are disabled');
  }
  const app = ctx.brand?.application;
  const current = new Map(ctx.targetShops.map(s=>[s.id,s]));
  if (!app || group.brand.id !== ctx.brand?.id || app.id !== group.brand.application?.id ||
      app.appId !== group.brand.application.appId || !group.shops.length || current.size !== group.shops.length ||
      group.shops.some(s=>current.get(s.id)?.appShopId !== s.appShopId || current.get(s.id)?.shopId !== s.shopId)) {
    throw new Error('The stores or linked application changed. Upload the file again.');
  }

  if (simulation) {
    await claimHoursFile(path);
    const today = todayInMexico();
    for (const shop of group.shops) {
      if ('week' in shop) {
        weeklyGroups(shop.week);
      } else {
        const changes = expandPeriods(shop.periods);
        if (!changes.length || changes[0].date < today) throw new Error('A requested date has expired.');
        changes.forEach(holiday);
      }
    }
    const total = group.shops.length;
    ctx.addNote('Local simulation · ' + (weekly?'Permanent hours':'Special hours') +
      ' · Validated ' + total + ' store(s). No changes were sent to DiDi.');
    return {simulation:true, total, simulated:total, success:0, unchanged:0, failed:0, failedShops:[]};
  }

  // Only live executions reach the existing DiDi client and its credentials.
  const failedShops: Array<{shopId:string;rows:number[];error:string;uncertain?:true}> = [];
  let unchanged = 0;
  const secret = app.appSecret;
  // Consume the validated execution file exactly once. Even a stalled worker recovery
  // cannot repeat a POST if the first worker stops after sending it. The original
  // workbook is held separately for review.
  await claimHoursFile(path);

  const throttled = new Map<number,string>();
  const limits = new Set<string>();
  let recovered = 0;
  let retryAfter = 0;
  const visit = async (i: number, retryToken?: string) => {
    const shop = group.shops[i];
    let stage = weekly?'validate the weekly hours':'validate the dates';
    let uncertain = false;
    try {
      const regular = 'week' in shop ? weeklyGroups(shop.week) : null;
      const changes = 'periods' in shop ? expandPeriods(shop.periods) : [];
      if (!weekly && (!changes.length || changes[0].date < todayInMexico())) throw new Error();
      stage = 'authenticate the store';
      const token = retryToken ?? await getAuthToken(app.appId, secret, shop.appShopId, AbortSignal.timeout(30000), {background:true});
      if (!token) throw new Error();
      stage = 'read store details from DiDi';
      const detail = await storeRead(app.appId, 'detail', () => fetch(DIDI_BASE + '/v1/shop/shop/detail?auth_token=' + encodeURIComponent(token),
        { signal:AbortSignal.timeout(20000) }));
      // HTTP 429 can have an empty or non-JSON response.
      const body = await detail.text();
      const response = detail.status === 429 ? null : parseJsonKeepingIds(body);
      if (detail.status === 429 || response?.errno === 10005 || response?.errno === '10005') {
        const code = detail.status === 429 ? 'HTTP 429' : '10005';
        if (retryToken === undefined) {
          limits.add(code);
          throttled.set(i,token);
          retryAfter = Date.now() + DETAIL_RETRY_MS;
          return;
        }
        stage = 'read store details after one retry (DiDi rate limit ' + code + ')';
        throw new Error();
      }
      if (!detail.ok || response?.errno !== 0 || !response.data) throw new Error();
      const data = response.data;
      stage = 'verify the store identifiers in DiDi';
      if (String(data.shop_id ?? data.shopId) !== shop.shopId ||
          String(data.app_shop_id ?? data.appShopId) !== shop.appShopId) throw new Error();
      // A recovered read is distinct from the outcome of any subsequent update.
      if (retryToken !== undefined) recovered++;
      let update;
      if ('week' in shop) {
        if (matchesWeek(data.biz_day_time ?? data.bizDayTime,shop.week)) { unchanged++;return; }
        update={biz_day_time:regular};
      } else {
        stage = 'read the existing special hours safely';
        const { changed, overrides } = mergeHolidays(data.biz_holiday_time ?? data.bizHolidayTime, changes);
        if (!changed) { unchanged++; return; }
        // DiDi can return old holidays. Their presence alone must never trigger an update.
        const today = todayInMexico();
        if (changes.some(change => change.date < today)) throw new Error('A requested date has expired.');
        update={biz_holiday_time:overrides.filter(item => item.bizHoliday >= today)};
      }
      stage = 'confirm the update in DiDi';
      // A timeout or unreadable response may follow a committed change. Never replay a POST.
      uncertain = true;
      const result = await fetch(DIDI_BASE + '/v1/shop/shop/update', {
        method:'POST',redirect:'error',headers:{'Content-Type':'application/json'},signal:AbortSignal.timeout(30000),
        body: JSON.stringify({auth_token:token,app_shop_id:shop.appShopId,...update}),
      });
      stage += ' (HTTP ' + result.status + ')';
      uncertain = !(result.status >= 400 && result.status < 500 && result.status !== 408);
      const reply = parseJsonKeepingIds(await result.text());
      if (!result.ok || reply?.errno !== 0) {
        if (Number.isInteger(reply?.errno) || (typeof reply?.errno === 'string' && /^-?\d{1,10}$/.test(reply.errno))) {
          stage = 'confirm the update in DiDi (HTTP ' + result.status + ', errno ' + reply.errno + ')';
          if (Number(reply.errno) !== 0 && result.status < 500 && result.status !== 408) uncertain = false;
        }
        throw new Error();
      }
    } catch {
      // Never include remote URLs, secrets or raw responses in a task note.
      const source='week' in shop?shop.week:shop.periods;
      failedShops.push({
        shopId:shop.shopId, rows:[...new Set(source.map(p=>p.sourceRow))],
        error:'Could not ' + stage + '.' + (uncertain ? ' Outcome unknown. Verify the hours before resending.' : ''),
        ...(uncertain && {uncertain:true as const}),
      });
    }
  };
  for (let i = 0; i < group.shops.length; i++) {
    if (i && i % BATCH_SIZE === 0) await sleep(COOLDOWN_BATCH_MS);
    await visit(i);
  }
  if (throttled.size) {
    // One shared delay from the last throttled read, never a minute per store.
    ctx.addNote('DiDi rate limit ' + [...limits].join(' / ') + ' · Retrying store details once for ' + throttled.size + ' store' + (throttled.size === 1 ? '' : 's') + '.');
    const delay = retryAfter - Date.now();
    if (delay > 0) await sleep(delay);
    let retried = 0;
    for (const [i,token] of throttled) {
      if (retried && retried % BATCH_SIZE === 0) await sleep(COOLDOWN_BATCH_MS);
      await visit(i,token);
      retried++;
    }
  }
  const total = group.shops.length;
  const success = total - failedShops.length;
  const updated = success - unchanged;
  const partial = success > 0 && failedShops.length > 0;
  const uncertain = failedShops.filter(f=>f.uncertain).length;
  const detailRetries = { limited: throttled.size, recovered, exhausted: throttled.size - recovered };
  if (detailRetries.limited) {
    ctx.addNote('Store details · Rate limited ' + detailRetries.limited + ' · Recovered ' + recovered +
      ' · Retries exhausted ' + detailRetries.exhausted + '.');
  }
  ctx.addNote((partial?'Partial result · ':'') + (weekly?'Permanent hours':'Special hours')+' · Updated ' + updated +
    ' · Unchanged ' + unchanged + ' · Failed ' + failedShops.length + '.');
  if (uncertain) ctx.addNote('Unconfirmed updates included in Failed · ' + uncertain +
    '. Verify the hours in DiDi before resending.');
  for (const failure of failedShops.slice(0,50)) {
    ctx.addNote('Excel row(s) ' + failure.rows.join(', ') + ' · Shop ID ' + failure.shopId + ' · ' + failure.error);
  }
  if (!success) throw new Error('No stores were confirmed. Check the task notes.');
  return {total, success, updated, unchanged, failed:failedShops.length, failedShops, partial, uncertain, detailRetries};
}
