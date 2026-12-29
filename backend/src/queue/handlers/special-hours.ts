import { readFile, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import {
  DetailCooldownError, parseRetryAfterMs, recordDetailLimit, recordDetailSuccess, storeRead,
} from '../../shops/didi-read-budget';
import { decrypt } from '../../common/crypto.util';
import { calendarDate, HoursChange, HoursGroup, normalizeHours, expandPeriods, todayInMexico } from '../../tasks/special-hours';
import { localHoursSimulation, SIMULATED_HOURS_PREFIX } from '../../tasks/business-hours-schedule';
import type { WeeklyGroup, WeekDay } from '../../tasks/weekly-hours';
import type { HandlerContext } from '../handler.processor';
import { BATCH_SIZE, COOLDOWN_BATCH_MS, DIDI_BASE, getAuthToken, parseJsonKeepingIds, sleep } from './didi-food.util';

const RETRY_ROUNDS_MS = [60_000, 120_000, 240_000];
const MAX_AUTOMATIC_DELAY_MS = 300_000;
type Endpoint = 'auth' | 'detail' | 'update';
type Pending = { index: number; token?: string; verifyOnly: boolean };
type Failure = {
  shopId: string; rows: number[]; error: string;
  retryable?: true; uncertain?: true; notBefore?: string;
};

class HoursLimit extends Error {
  constructor(readonly endpoint: Endpoint, readonly code: string, readonly delayMs: number) {
    super('DiDi rate limit ' + code);
  }
}

async function readDetail(appId: string, token: string) {
  try {
    return await storeRead(appId, 'detail', async () => {
      const res = await fetch(DIDI_BASE + '/v1/shop/shop/detail?auth_token=' + encodeURIComponent(token),
        {redirect:'error', signal: AbortSignal.timeout(20_000)});
      // Signal pressure before releasing the slot so queued jobs see the cooldown.
      const body = await res.text();
      const response = res.status === 429 ? null : parseJsonKeepingIds(body);
      if (res.status === 429 || response?.errno === 10005 || response?.errno === '10005') {
        const delay = recordDetailLimit(appId, res.headers.get('retry-after'));
        throw new HoursLimit('detail', res.status === 429 ? 'HTTP 429' : '10005', delay);
      }
      if (!res.ok || response?.errno !== 0 || !response.data) throw new Error();
      recordDetailSuccess(appId);
      return response.data;
    }, undefined, 'hours');
  } catch (error) {
    if (error instanceof DetailCooldownError) throw new HoursLimit('detail', '10005', error.retryAfterMs);
    throw error;
  }
}

async function sendHours(body: string) {
  let status = 0;
  try {
    const res = await fetch(DIDI_BASE + '/v1/shop/shop/update', {
      method:'POST', redirect:'error', headers:{'Content-Type':'application/json'},
      signal: AbortSignal.timeout(30_000), body,
    });
    status = res.status;
    const text = await res.text();
    const reply = status === 429 ? null : parseJsonKeepingIds(text);
    // Only explicit rate-limit rejections allow a fresh read-and-compare before another write.
    if (status === 429 || (res.ok && (reply?.errno === 10005 || reply?.errno === '10005'))) {
      throw new HoursLimit('update', status === 429 ? 'HTTP 429' : '10005',
        parseRetryAfterMs(res.headers.get('retry-after')));
    }
    if (res.ok && reply?.errno === 0) return {accepted:true};
    const code = Number.isInteger(reply?.errno) || typeof reply?.errno === 'string' ? String(reply.errno) : '';
    if (status < 500 && status !== 408 && /^-?\d{1,10}$/.test(code) && Number(code) !== 0) {
      return {accepted:false, rejection:'HTTP ' + status + ', errno ' + code};
    }
  } catch (error) {
    if (error instanceof HoursLimit) throw error;
    // Never expose raw transport errors. The server may have committed a timed out request.
  }
  return status >= 400 && status < 500 && status !== 408
    ? {accepted:false, rejection:'HTTP ' + status}
    : {accepted:false};
}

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

export function existingHoliday(value: unknown): Holiday {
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
  const retryId = ctx.hoursRetryId;
  const valid = ctx.manualHoursRetry
    ? retryId && /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(retryId)
      && filename === 'horarios-' + ctx.taskId + '-' + retryId + '.enc'
    : !retryId && (simulation || filename === 'horarios-' + ctx.taskId + '.enc');
  if (!valid) {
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

  // The credential is a decrypting getter. Resolve it just once per verified
  // task, before consuming the single-use file, including across retry rounds.
  const secret = app.appSecret;
  // Claim exactly once. Only this worker may replay a rejected request, never a stalled job.
  await claimHoursFile(path);
  const failedShops: Failure[] = [];
  const total = group.shops.length;
  const previousUncertain = new Set(ctx.uncertainHours);
  let unchanged = 0;
  let verifiedAfterUncertain = 0;
  const limits = {auth:new Set<number>(), detail:new Set<number>(), update:new Set<number>()};
  const recovered = {auth:new Set<number>(), detail:new Set<number>(), update:new Set<number>()};
  const markRecovered = (endpoint: Endpoint, index: number) => {
    if (limits[endpoint].has(index)) recovered[endpoint].add(index);
  };
  let pending: Pending[] = [];
  let nextRetry = 0;
  const reasons = new Set<string>();

  const visit = async ({index, token, verifyOnly}: Pending, round: number): Promise<void> => {
    const shop = group.shops[index];
    let stage = weekly ? 'validate the weekly hours' : 'validate the dates';
    try {
      const regular = 'week' in shop ? weeklyGroups(shop.week) : null;
      const changes = 'periods' in shop ? expandPeriods(shop.periods) : [];
      if (!weekly && (!changes.length || changes[0].date < todayInMexico())) throw new Error();
      stage = 'authenticate the store';
      if (!token) {
        try {
          token = await getAuthToken(app.appId, secret, shop.appShopId, AbortSignal.timeout(30_000),
            {background:true, inventory:true});
        } catch (error) {
          if (error instanceof Error && error.message.endsWith('(errno=10005)')) {
            throw new HoursLimit('auth', '10005', 0);
          }
          throw error;
        }
        if (!token) throw new Error();
      }
      markRecovered('auth', index);
      stage = 'read store details from DiDi';
      const data = await readDetail(app.appId, token);
      stage = 'verify the store identifiers in DiDi';
      if (String(data.shop_id ?? data.shopId) !== shop.shopId ||
          String(data.app_shop_id ?? data.appShopId) !== shop.appShopId) throw new Error();
      markRecovered('detail', index);

      // Rebuild from the latest calendar on every visit, retaining unrelated dates.
      let update;
      if ('week' in shop) {
        if (!matchesWeek(data.biz_day_time ?? data.bizDayTime, shop.week)) update = {biz_day_time:regular};
      } else {
        stage = 'read the existing special hours safely';
        const {changed, overrides} = mergeHolidays(data.biz_holiday_time ?? data.bizHolidayTime, changes);
        const today = todayInMexico();
        if (changes.some(change => change.date < today)) throw new Error();
        if (changed) update = {biz_holiday_time:overrides.filter(item => item.bizHoliday >= today)};
      }
      if (!update) {
        if (verifyOnly) verifiedAfterUncertain++;
        else unchanged++;
        markRecovered('update', index);
        return;
      }
      if (verifyOnly) {
        stage = 'verify a previous update against the current DiDi hours';
        throw new Error();
      }
      if (round > 0 || ctx.manualHoursRetry) {
        stage = 'confirm that this is still the latest authorized schedule';
        if (ctx.manualHoursRetry && !ctx.checkHoursCurrent) throw new Error();
        await ctx.checkHoursCurrent?.(shop.shopId);
      }
      stage = 'confirm the update in DiDi';
      const result = await sendHours(JSON.stringify({auth_token:token, app_shop_id:shop.appShopId, ...update}));
      if (!result.accepted) {
        if (result.rejection) {
          stage += ' (' + result.rejection + ')';
          throw new Error();
        }
        // Unknown outcome. This store is now permanently read-only for this execution.
        // A rate-limited verification re-enters the same bounded queue in read-only mode.
        return visit({index,token,verifyOnly:true}, round);
      }
      markRecovered('update', index);
    } catch (error) {
      const limit = error instanceof HoursLimit ? error : undefined;
      if (limit) {
        limits[limit.endpoint].add(index);
        recovered[limit.endpoint].delete(index);
        if (round < RETRY_ROUNDS_MS.length && limit.delayMs <= MAX_AUTOMATIC_DELAY_MS) {
          pending.push({index, token, verifyOnly});
          nextRetry = Math.max(nextRetry, Date.now() + Math.max(RETRY_ROUNDS_MS[round], limit.delayMs));
          reasons.add(limit.code);
          return;
        }
        stage += ' (' + limit.message + ')';
      }
      const source = 'week' in shop ? shop.week : shop.periods;
      const notBefore = limit?.delayMs ? new Date(Date.now() + limit.delayMs).toISOString() : undefined;
      failedShops.push({
        shopId:shop.shopId, rows:[...new Set(source.map(p=>p.sourceRow))],
        error:'Could not ' + stage + '.' +
          (verifyOnly ? ' Outcome unknown. Verify the hours before resending.' : '') +
          (notBefore ? ' Retry after ' + notBefore + '.' : ''),
        ...(verifyOnly && {uncertain:true}),
        ...((limit || verifyOnly) && {retryable:true}),
        ...(notBefore && {notBefore}),
      });
    }
  };

  let queue: Pending[] = group.shops.map((shop, index) => ({index,verifyOnly:previousUncertain.has(shop.shopId)}));
  for (let round = 0; queue.length; round++) {
    for (let i = 0; i < queue.length; i++) {
      if (i && i % BATCH_SIZE === 0) await sleep(COOLDOWN_BATCH_MS);
      await visit(queue[i], round);
    }
    queue = pending;
    pending = [];
    if (!queue.length) break;
    // One wait per round across the affected stores. Jitter avoids resuming simultaneous brands in lockstep.
    nextRetry = Math.max(nextRetry, Date.now()) + Math.floor(Math.random() * 5_000);
    const nextRetryAt = new Date(nextRetry).toISOString();
    ctx.addNote('DiDi rate limit ' + [...reasons].join(' / ') + ' · Retry ' + (round+1) + '/' +
      RETRY_ROUNDS_MS.length + ' · ' + queue.length + ' pending · ' + nextRetryAt + '.');
    await ctx.hoursProgress?.({
      pending:queue.length, round:round+1, nextRetryAt, total,
      shopIds:queue.map(item => group.shops[item.index].shopId),
    });
    const delay = nextRetry - Date.now();
    if (delay > 0) await sleep(delay);
    reasons.clear();
    nextRetry = 0;
  }

  const success = total - failedShops.length;
  const updated = success - unchanged;
  const partial = success > 0 && failedShops.length > 0;
  const uncertain = failedShops.filter(f=>f.uncertain).length;
  const metrics = (endpoint: Endpoint, title: string) => {
    const limited = limits[endpoint].size;
    const count = recovered[endpoint].size;
    const exhausted = limited - count;
    if (limited) ctx.addNote(title + ' · Rate limited ' + limited + ' · Recovered ' + count +
      ' · Retries exhausted ' + exhausted + '.');
    return {limited, recovered:count, exhausted};
  };
  const authRetries = metrics('auth', 'Store authentication');
  const detailRetries = metrics('detail', 'Store details');
  const updateRetries = metrics('update', 'Store updates');
  if (verifiedAfterUncertain) ctx.addNote('Updates confirmed by reading DiDi after an unknown outcome · ' + verifiedAfterUncertain + '.');
  ctx.addNote((partial?'Partial result · ':'') + (weekly?'Permanent hours':'Special hours')+' · Updated ' + updated +
    ' · Unchanged ' + unchanged + ' · Failed ' + failedShops.length + '.');
  if (uncertain) ctx.addNote('Unconfirmed updates included in Failed · ' + uncertain +
    '. Verify the hours in DiDi before resending.');
  for (const failure of failedShops.slice(0,50)) {
    ctx.addNote('Excel row(s) ' + failure.rows.join(', ') + ' · Shop ID ' + failure.shopId + ' · ' + failure.error);
  }
  // Return recoverable failures even when every store was throttled, so manual retries
  // can be scoped to the failed IDs and never replay the original workbook.
  if (!success && !ctx.manualHoursRetry && !failedShops.some(f=>f.retryable)) {
    throw new Error('No stores were confirmed. Check the task notes.');
  }
  return {
    total, success, updated, unchanged, failed:failedShops.length, failedShops, partial, uncertain,
    authRetries, detailRetries, updateRetries, verifiedAfterUncertain,
  };
}
