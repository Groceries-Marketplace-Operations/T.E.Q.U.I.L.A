import { strict as assert } from 'node:assert';
import { test, type TestContext } from 'node:test';
import * as files from 'node:fs/promises';
import { encrypt } from '../src/common/crypto.util';
import * as didi from '../src/queue/handlers/didi-food.util';
import { runSpecialHours } from '../src/queue/handlers/special-hours';

type MockShop = { id: string; appShopId: string; shopId: string };

function setup(t: TestContext, count: number, options: {
  detail: (shop: MockShop, attempt: number) => Response | undefined;
  update?: (shop: MockShop) => Response;
  weekly?: boolean;
  auth?: (attempt: number) => Response | undefined;
  check?: (shopId: string) => Promise<void>;
  manual?: boolean;
  uncertain?: number[];
}) {
  const brand = { id: 'sample', application: { id: 'app', appId: 'demo' } };
  const shops = Array.from({ length: count }, (_, i) => ({
    id: String(i), appShopId: 'store-' + i, shopId: String(5700000000000000000n + BigInt(i)),
    ...(options.weekly
      ? { week: Array.from({length: 7}, () => ({ hours: '10:00-19:00', sourceRow: i + 8 })) }
      : { periods: [{start:'2030-01-01', end:'2030-01-01', hours:'10:00-19:00', sourceRow:i+8}] }),
  }));
  const key = 'ac'.repeat(32);
  const file = encrypt(JSON.stringify({brand, shops, ...(options.weekly && {weekly:true})}), key);
  const env = process.env;
  process.env = {...env, APP_SECRET_ENCRYPTION_KEY:key, BULK_HOURS_SIMULATION:'false',
    BULK_SPECIAL_HOURS_LIVE:'true', BULK_PERMANENT_HOURS_LIVE:'true'};
  t.after(() => { process.env = env; });
  t.mock.method(files, 'readFile', async () => file);
  t.mock.method(files, 'unlink', async () => {});
  const delays: number[] = [];
  t.mock.method(didi, 'sleep', async (ms: number) => { delays.push(ms); });
  t.mock.method(Math, 'random', () => 0.2);
  t.mock.method(Date, 'now', () => Date.parse('2026-12-28T13:00:00Z'));
  const notes: string[] = [];
  const reads = new Map<string,number>();
  const posts: string[] = [];
  let refresh = 0;
  const bodies: Record<string,unknown>[] = [];
  const progress: Array<{pending:number;round:number;nextRetryAt:string;total:number;shopIds:string[]}> = [];
  const byCode = new Map(shops.map(s=>[s.appShopId,s]));
  t.mock.method(globalThis, 'fetch', async (input: string | URL, init?: RequestInit) => {
    const url = new URL(input);
    const code = url.searchParams.get('app_shop_id');
    switch (url.pathname) {
      case '/v1/auth/authtoken/refresh': return options.auth?.(++refresh) ?? Response.json({errno:0,data:{refresh_token:'test'}});
      case '/v1/auth/authtoken/get': return Response.json({errno:0,data:{auth_token:code}});
      case '/v1/shop/shop/detail': {
        const shop = byCode.get(url.searchParams.get('auth_token')!)!;
        const attempt = (reads.get(shop.id) ?? 0) + 1;
        reads.set(shop.id, attempt);
        return options.detail(shop, attempt) ?? Response.json({errno:0,data:{
          shop_id:shop.shopId, app_shop_id:shop.appShopId, biz_holiday_time:[], biz_day_time:[],
        }});
      }
      case '/v1/shop/shop/update': {
        const shop = byCode.get(JSON.parse(String(init?.body)).app_shop_id)!;
        posts.push(shop.id);
        bodies.push(JSON.parse(String(init?.body)));
        return options.update?.(shop) ?? Response.json({errno:0});
      }
      default: throw new Error('Unexpected endpoint');
    }
  });
  const id = '6ff6020a-ce27-47d2-a5c0-802b578efabb';
  const ctx = {
    manualHoursRetry:options.manual,
    hoursRetryId:options.manual ? id : undefined,
    uncertainHours:options.uncertain?.map(i=>shops[i].shopId),
    checkHoursCurrent:options.check ?? (async()=>{}),
    hoursProgress:async (state:typeof progress[number])=>{progress.push(state);},
    taskId:'demo', brand:{...brand,application:{...brand.application,appSecret:'sample'}},
    targetShops:shops, hoursScopeValid:true, addNote:(s:string)=>notes.push(s), isLastAttempt:true};
  return {notes, posts, reads, delays, progress, bodies, shops, run:(filename?:string)=>runSpecialHours(ctx as never,
    filename ?? (options.manual ? 'horarios-demo-' + id + '.enc' : 'horarios-demo.enc'))};
}

test('351 stores with 9 throttled detail reads recover together without duplicating writes', async t => {
  const h = setup(t,351,{ detail: (shop,n) => Number(shop.id)<9 && n===1
    ? Response.json({errno:shop.id==='0'?'10005':10005}) : undefined });
  const result = await h.run();
  assert.deepEqual(result.detailRetries,{limited:9,recovered:9,exhausted:0});
  assert.equal(result.updated,351);
  assert.equal(result.partial,false);
  assert.equal(result.uncertain,0);
  assert.equal([...h.reads.values()].reduce((sum,n)=>sum+n,0),360);
  assert.equal(h.posts.length,351);
  assert.equal(new Set(h.posts).size,351);
  assert.deepEqual(h.delays.filter(ms=>ms>didi.COOLDOWN_BATCH_MS),[61_000]);
  assert.deepEqual(h.progress, [{pending:9, round:1, nextRetryAt:'2026-12-28T13:01:01.000Z', total:351,
    shopIds:h.shops.slice(0,9).map(s=>s.shopId)}]);
  assert.match(h.notes.join(' '),/DiDi rate limit 10005 · Retry 1\/3 · 9 pending/);
  assert.ok(h.notes.includes('Special hours · Updated 351 · Unchanged 0 · Failed 0.'));
  assert.ok(h.notes.includes('Store details · Rate limited 9 · Recovered 9 · Retries exhausted 0.'));
});

test('weekly hours retry 429 after 1/2/4 minutes and track only stores still pending', async t => {
  const h = setup(t,3,{weekly:true,detail:(shop,n) => {
    if (shop.id==='0') return new Response('Busy',{status:429});
    if (shop.id==='1' && n===1) return new Response(null,{status:429});
  }});
  const result = await h.run();
  assert.deepEqual([...h.reads.values()],[4,2,1]);
  assert.deepEqual(h.delays,[61_000,121_000,241_000]);
  assert.deepEqual(h.progress.map(p=>p.pending),[2,1,1]);
  assert.deepEqual(h.posts,['2','1']);
  assert.deepEqual(result.detailRetries,{limited:2,recovered:1,exhausted:1});
  assert.equal(result.partial,true);
  assert.equal(result.uncertain,0);
  assert.equal(result.failedShops[0].retryable,true);
  assert.match(result.failedShops[0].error,/HTTP 429/);
  assert.ok(h.notes.includes('Partial result · Permanent hours · Updated 2 · Unchanged 0 · Failed 1.'));
});

test('unknown writes are read back, never replayed or logged with raw response bodies', async t => {
  const h = setup(t,5,{
    detail:()=>undefined,
    update:shop=>{
      if (shop.id==='0') throw new Error('timeout PRIVATE');
      if (shop.id==='1') return new Response('PRIVATE',{status:502});
      if (shop.id==='2') return Response.json({});
      if (shop.id==='3') return Response.json({errno:10101,errmsg:'PRIVATE'});
      return Response.json({errno:0});
    },
  });
  const result = await h.run();
  assert.deepEqual(h.posts,['0','1','2','3','4']);
  assert.deepEqual([...h.reads.values()],[2,2,2,1,1]);
  assert.equal(result.partial,true);
  assert.equal(result.failed,4);
  assert.equal(result.updated,1);
  assert.equal(result.uncertain,3);
  assert.deepEqual(result.failedShops.filter(f=>f.uncertain && f.retryable).map(f=>f.rows),[[8],[9],[10]]);
  assert.equal(result.failedShops[3].retryable,undefined);
  assert.match(h.notes.join(' '),/errno 10101/);
  assert.doesNotMatch(JSON.stringify([result,h.notes]),/PRIVATE|auth_token|store-0/);
});

test('all throttled stores preserve recoverable failures without a single write', async t => {
  const h = setup(t,1,{detail:()=>Response.json({errno:10005})});
  const result = await h.run();
  assert.equal(h.reads.get('0'),4);
  assert.equal(h.posts.length,0);
  assert.equal(result.success,0);
  assert.equal(result.failedShops[0].shopId,h.shops[0].shopId);
  assert.equal(result.failedShops[0].retryable,true);
  assert.match(h.notes.join(' '),/Recovered 0 · Retries exhausted 1/);
  assert.doesNotMatch(h.notes.join(' '),/Partial result/);
});

function current(shop: MockShop, overrides: Record<string,unknown> = {}) {
  return Response.json({errno:0,data:{shop_id:shop.shopId, app_shop_id:shop.appShopId,
    biz_holiday_time:[{biz_holiday:'2030-01-01',rest_all_day:false,biz_time:[{begin:'10:00',end:'19:00'}]}],
    biz_day_time:[{biz_day:[1,2,3,4,5,6,7],biz_time:[{begin:'10:00',end:'19:00'}]}],...overrides}});
}

test('GET honors Retry-After and skips stores already matching the request', async t=>{
  const h = setup(t,1,{detail:(s,n)=>n===1
    ? new Response('limited',{status:429,headers:{'Retry-After':'90'}})
    : current(s)});
  const result = await h.run();
  assert.equal(result.unchanged,1);
  assert.deepEqual(h.delays,[91_000]);
  assert.equal(h.posts.length,0);
});

test('explicit POST rejection retries only after a fresh GET, merging newly observed dates', async t=>{
  let attempted = 0;
  const h = setup(t,2,{
    detail:(s,n)=>n===1 ? undefined : s.id==='0' ? current(s) : current(s, {
      biz_holiday_time:[{biz_holiday:'2030-01-02',rest_all_day:true,biz_time:[]}],
    }),
    update:s=>s.id==='0' ? Response.json({errno:'10005'}) :
      ++attempted===1 ? new Response('busy',{status:429,headers:{'Retry-After':'Mon, 28 Dec 2026 13:02:15 GMT'}})
      : Response.json({errno:0}),
  });
  const result = await h.run();
  assert.deepEqual(h.delays,[136_000]);
  assert.deepEqual(h.posts,['0','1','1']);
  assert.equal(result.unchanged,1);
  assert.equal(result.updated,1);
  assert.deepEqual(result.updateRetries,{limited:2,recovered:2,exhausted:0});
  assert.deepEqual(h.bodies[2].biz_holiday_time,[
    {bizHoliday:'2030-01-01',restAllDay:false,bizTime:[{begin:'10:00',end:'19:00'}]},
    {bizHoliday:'2030-01-02',restAllDay:true,bizTime:[]},
  ]);
});

test('an uncertain POST is reconciled after its GET is rate limited without extra writes', async t=>{
  const h = setup(t,1,{
    detail:(s,n)=> n===1 ? undefined : n===2 ? Response.json({errno:10005}) : current(s),
    update:()=>{throw new Error('Timeout');},
  });
  const result = await h.run();
  assert.deepEqual(h.posts,['0']);
  assert.equal(h.reads.get('0'),3);
  assert.deepEqual(h.delays,[61_000]);
  assert.equal(result.updated,1);
  assert.equal(result.unchanged,0);
  assert.equal(result.verifiedAfterUncertain,1);
  assert.equal(result.uncertain,0);
});

test('manual retries require the correct claim filename and verify uncertain hours read-only', async t=>{
  const checked:string[]=[];
  const h = setup(t,3,{manual:true,weekly:true,uncertain:[0,1],
    check:async id=>{checked.push(id);},
    detail:s=>s.id==='0' ? current(s) : undefined});
  await assert.rejects(h.run('horarios-demo.enc'),/scope changed/);
  await assert.rejects(h.run('horarios-demo-f3d3436e-773a-4857-9f75-dd8590ac031a.enc'),/scope changed/);
  const result = await h.run();
  assert.deepEqual(checked,[h.shops[2].shopId]);
  assert.deepEqual(h.posts,['2']);
  assert.equal(result.verifiedAfterUncertain,1);
  assert.equal(result.uncertain,1);
  assert.equal(result.failedShops[0].shopId,h.shops[1].shopId);
});

test('a newer request prevents a stale retry write',async t=>{
  const h = setup(t,2,{check:async()=>{throw new Error('PRIVATE conflict');},
    detail:(s,n)=>s.id==='1' && n===1 ? Response.json({errno:10005}) : undefined});
  const result = await h.run();
  assert.deepEqual(h.posts,['0']);
  assert.equal(result.failedShops[0].shopId,h.shops[1].shopId);
  assert.equal(result.failedShops[0].retryable,undefined);
  assert.doesNotMatch(h.notes.join(' '),/PRIVATE/);
});

test('long Retry-After defers the store to manual recovery with an explicit deadline',async t=>{
  const h=setup(t,1,{detail:()=>new Response(null,{status:429,headers:{'Retry-After':'600'}})});
  const result=await h.run();
  assert.deepEqual(h.posts,[]);
  assert.deepEqual(h.delays,[]);
  assert.equal(result.failedShops[0].notBefore,'2026-12-28T13:10:00.000Z');
});

test('authentication throttling retries without exposing credentials', async t=>{
  const h=setup(t,1,{detail:()=>undefined,auth:n=>n===1?new Response('PRIVATE',{status:429}):undefined});
  const result=await h.run();
  assert.deepEqual(h.posts,['0']);
  assert.deepEqual(result.authRetries,{limited:1,recovered:1,exhausted:0});
  assert.doesNotMatch(JSON.stringify([result,h.notes]),/PRIVATE|auth_token/);
});

test('a malformed POST status cannot authorize a second write',async t=>{
  const h=setup(t,1,{detail:()=>undefined,update:()=>Response.json({errno:[10005]})});
  const result=await h.run();
  assert.deepEqual(h.posts,['0']);
  assert.equal(h.reads.get('0'),2);
  assert.equal(result.uncertain,1);
  assert.equal(result.updateRetries?.limited,0);
});

test('exhausted POST throttles preserve only the affected shop for manual recovery',async t=>{
  const h=setup(t,2,{detail:()=>undefined,update:s=>Response.json({errno:s.id==='0'?10005:0})});
  const result=await h.run();
  assert.deepEqual(h.posts,['0','1','0','0','0']);
  assert.deepEqual([...h.reads.values()],[4,1]);
  assert.deepEqual(result.updateRetries,{limited:1,recovered:0,exhausted:1});
  assert.equal(result.updated,1);
  assert.equal(result.failed,1);
  assert.equal(result.uncertain,0);
  assert.equal(result.failedShops[0].shopId,h.shops[0].shopId);
  assert.equal(result.failedShops[0].retryable,true);
});
