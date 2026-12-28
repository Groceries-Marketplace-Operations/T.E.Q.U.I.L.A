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
  t.mock.method(Date, 'now', () => Date.parse('2026-12-28T13:00:00Z'));
  const notes: string[] = [];
  const reads = new Map<string,number>();
  const posts: string[] = [];
  const byCode = new Map(shops.map(s=>[s.appShopId,s]));
  t.mock.method(globalThis, 'fetch', async (input: string | URL, init?: RequestInit) => {
    const url = new URL(input);
    const code = url.searchParams.get('app_shop_id');
    switch (url.pathname) {
      case '/v1/auth/authtoken/refresh': return Response.json({errno:0,data:{refresh_token:'test'}});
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
        return options.update?.(shop) ?? Response.json({errno:0});
      }
      default: throw new Error('Unexpected endpoint');
    }
  });
  const ctx = {taskId:'demo', brand:{...brand,application:{...brand.application,appSecret:'sample'}},
    targetShops:shops, hoursScopeValid:true, addNote:(s:string)=>notes.push(s), isLastAttempt:true};
  return {notes, posts, reads, delays, run:()=>runSpecialHours(ctx as never, 'horarios-demo.enc')};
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
  assert.ok(h.notes.includes('DiDi rate limit 10005 · Retrying store details once for 9 stores.'));
  assert.ok(h.notes.includes('Special hours · Updated 351 · Unchanged 0 · Failed 0.'));
  assert.ok(h.notes.includes('Store details · Rate limited 9 · Recovered 9 · Retries exhausted 0.'));
});

test('weekly hours retry a plain HTTP 429 once and report an exhausted read separately', async t => {
  const h = setup(t,3,{weekly:true,detail:(shop,n) => {
    if (shop.id==='0') return new Response('Busy',{status:429});
    if (shop.id==='1' && n===1) return new Response(null,{status:429});
  }});
  const result = await h.run();
  assert.deepEqual([...h.reads.values()],[2,2,1]);
  assert.deepEqual(h.posts,['2','1']);
  assert.deepEqual(result.detailRetries,{limited:2,recovered:1,exhausted:1});
  assert.equal(result.partial,true);
  assert.equal(result.uncertain,0);
  assert.match(result.failedShops[0].error,/one retry .*HTTP 429/);
  assert.ok(h.notes.includes('Partial result · Permanent hours · Updated 2 · Unchanged 0 · Failed 1.'));
});

test('uncertain writes stay in failed, with no replay or raw response in notes', async t => {
  const h = setup(t,6,{
    detail:(shop,n)=>shop.id==='0' && n===1 ? Response.json({errno:10005}) : undefined,
    update:shop=>{
      if (shop.id==='0') throw new Error('timeout PRIVATE');
      if (shop.id==='1') return new Response('PRIVATE',{status:502});
      if (shop.id==='2') return Response.json({errno:'10005'});
      if (shop.id==='3') return new Response('PRIVATE',{status:429});
      if (shop.id==='4') return Response.json({});
      return Response.json({errno:0});
    },
  });
  const result = await h.run();
  assert.deepEqual(h.posts,['1','2','3','4','5','0']);
  assert.deepEqual(result.detailRetries,{limited:1,recovered:1,exhausted:0});
  assert.equal(result.partial,true);
  assert.equal(result.failed,5);
  assert.equal(result.updated,1);
  assert.equal(result.uncertain,3);
  assert.deepEqual(result.failedShops.filter(f=>f.uncertain).map(f=>f.rows),[[9],[12],[8]]);
  assert.match(h.notes.join(' '),/errno 10005/);
  assert.match(h.notes.join(' '),/HTTP 429/);
  assert.doesNotMatch(JSON.stringify([result,h.notes]),/PRIVATE/);
});

test('two consecutive 10005 responses fail the store without a write or third read', async t => {
  const h = setup(t,1,{detail:()=>Response.json({errno:10005})});
  await assert.rejects(h.run(), /No stores were confirmed/);
  assert.equal(h.reads.get('0'),2);
  assert.equal(h.posts.length,0);
  assert.match(h.notes.join(' '),/Recovered 0 · Retries exhausted 1/);
  assert.match(h.notes.join(' '),/one retry .*10005/);
  assert.doesNotMatch(h.notes.join(' '),/Partial result/);
});
