import 'reflect-metadata';
import { strict as assert } from 'node:assert';
import { test, TestContext } from 'node:test';
import { ConfigService } from '@nestjs/config';
import { encrypt } from '../src/common/crypto.util';
import { detailStillStalled, stallEvidence, verifyStall } from '../src/integrations/cr-stall-closure';
import { StoreCrService } from '../src/integrations/store-cr.service';
import { activeCrClosureWhere, operationalDay } from '../src/integrations/store-cr.util';

const now = new Date('2026-12-22T22:18:35Z');
const cutoff = new Date(+now - 3600000);
const start = operationalDay('MX', now).start;
const stallShopId = '5764678654321098765';
const stalled = ['5764714141054992385', '5764714141054992386', '5764714141054992387'];
const evidence = { stalled, stallShopId, stallMinimum: 3, stallMinutes: 60 };
function detail(id: string) {
  return { order_id: id, status: 200, shop: { shop_id: stallShopId, app_shop_id: '0503' },
    order_timing: false, create_time: +cutoff / 1000 - 5000, shop_confirm_time: +cutoff / 1000 - 150,
    cancel_time: 0, complete_time: 0 };
}

test('strictly older than the threshold, exact shop and order IDs, only before pickup', () => {
  const check = (patch: object) => detailStillStalled({ ...detail(stalled[0]), ...patch }, stalled[0], stallShopId, '0503', cutoff, start);
  assert.equal(check({}), true);
  for (const status of [100,120,130,180,200]) assert.equal(check({ status }), true);
  for (const status of [140,150,160,170,190,400,500,600,901,921,922,945,999]) assert.equal(check({ status }), false);
  for (const patch of [{ order_id: stalled[1] }, { shop: null }, { shop: { shop_id: stallShopId, app_shop_id: '503' } },
    { shop: { shop_id: stalled[2], app_shop_id: '0503' } }, { cancel_time: 1000 }, { complete_time: 1000 },
    { order_timing: true }, { order_timing: undefined }, { create_time: +start / 1000 - 1 },
    { complete_time: null }, { cancel_time: '' }, { status: 100, shop_confirm_time: null },
    { shop_confirm_time: +cutoff / 1000 }, { shop_confirm_time: +cutoff / 1000 + 5 }, { shop_confirm_time: 0 },
    { status: undefined }]) assert.equal(check(patch), false, JSON.stringify(patch));
  assert.equal(check({ shop_confirm_time: +cutoff / 1000 - 1 }), true);
  assert.equal(stallEvidence({ ...evidence, stalled: [stalled[0], stalled[0], stalled[2]] }), null);
  assert.equal(stallEvidence({ ...evidence, stalled: [123, 456, 789] }), null);
});

function harness(t: TestContext) {
  t.mock.timers.enable({ apis: ['Date'], now: +now });
  const key = '77'.repeat(32);
  const config = new ConfigService({ APP_SECRET_ENCRYPTION_KEY: key, DCHAT_URL: 'https://alerts.example.test/',
    DCHAT_STORE_CLOSURE_GROUP_ID: 'closures' });
  const app = { id: 'app', appId: '123', appSecret: encrypt('secret', key) };
  const brand = { id: 'b', crAutoClosureEnabled: true, brandName: 'Brand', applicationId: 'app', country: 'MX',
    crAutoClosureThreshold: 50, crAutoClosureMinOrders: 3, crAutoClosureConsecutiveCancellations: 3 };
  const shop = { id: 's', brand, shopId: stallShopId, appShopId: '0503', name: 'Test store' };
  const candidate = { ...evidence, shopId: shop.id, brandId: brand.id, appShopId: shop.appShopId, applicationId: app.id, operationalStart: start };
  const closes: any[] = [], notices: string[] = [], decisions: any[] = [];
  const state = { row: null as any, localChecks: 0, stopAfterClaim: false, active: true, canClose: true, detailCalls: 0,
    fail: false, progressed: false, timeout: false, inTx: false };
  const db: any = {
    brand: { findMany: async () => [brand] },
    application: { findFirst: async () => app },
    shop: { findFirst: async () => state.active ? shop : null },
    appConfigOption: { findMany: async () => [], findUnique: async () => state.canClose ? null
      : { active: false, label: '{"crStallMinutes":60,"crStallMinOrders":3}' } },
    $executeRaw: async () => 1, $queryRaw: async () => [candidate],
    storeCrDecision: { create: async ({ data }: any) => decisions.push(data) },
    completionRateOrder: { findMany: async ({ where }: any) => {
      if (where.terminalTime !== null) return [];
      assert.equal(where.appShopId, '0503');
      assert.equal(where.didiShopId, stallShopId);
      assert.equal(where.eventTime.lt.getTime(), +cutoff);
      state.localChecks++;
      const ids = state.stopAfterClaim && state.localChecks > 1 ? stalled.slice(1) : stalled;
      return ids.map(orderId => ({ orderId, status: 120 }));
    } },
    storeCrClosure: {
      findUnique: async () => state.row && { ...state.row, shop: { shopId: stallShopId } },
      findFirst: async () => state.row,
      findMany: async () => state.row ? [{ ...state.row }] : [],
      create: async ({ data }: any) => (state.row = { ...data, id: 'c', status: 'pending', attempts: 0, notificationAttempts: 0, notificationStatus: 'waiting' }),
      update: async ({ data }: any) => Object.assign(state.row, data),
      updateMany: async ({ where, data }: any) => {
        if (!state.row || Object.keys(where).some(k => state.row[k] !== where[k])) return { count: 0 };
        for (const [key, val] of Object.entries(data)) state.row[key] = (val as any)?.increment ? state.row[key] + 1 : val;
        return { count: 1 };
      },
    },
  };
  db.$transaction = async (fn: any) => {
    state.inTx = true;
    try { return await fn(db); } finally { state.inTx = false; }
  };
  t.mock.method(global, 'fetch', async (input: any, init?: RequestInit) => {
    const url = new URL(String(input));
    if (url.pathname.endsWith('/authtoken/refresh')) return Response.json({ errno: 0, data: { refresh_token: 'r' } });
    if (url.pathname.endsWith('/authtoken/get')) return Response.json({ errno: 0, data: { auth_token: 't' } });
    if (url.pathname.endsWith('/shop/detail')) {
      assert.equal(state.inTx, false);
      return Response.json({ errno: 0, data: { shop_id: stallShopId, app_shop_id: shop.appShopId, biz_status: 1 } });
    }
    if (url.pathname.endsWith('/order/detail')) {
      assert.equal(state.inTx, false);
      state.detailCalls++;
      const id = url.searchParams.get('order_id')!;
      if (id === stalled[1] && state.fail) throw new Error('timeout');
      const data = detail(id);
      if (id === stalled[2] && state.progressed) data.status = 140;
      return new Response(JSON.stringify({ errno: 0, data }).replace('"' + id + '"', id).replace('"' + stallShopId + '"', stallShopId));
    }
    if (url.pathname === '/v1/shop/shop/setStatus') {
      closes.push(JSON.parse(String(init?.body)));
      if (state.timeout) throw new Error('uncertain');
      return Response.json({ errno: 0 });
    }
    if (url.pathname === '/closures') {
      notices.push(JSON.parse(String(init?.body)).text);
      return Response.json({});
    }
    throw new Error('Unexpected API');
  });
  return { state, closes, decisions, notices, service: new StoreCrService(db, config) };
}

test('three distinct orders trigger one closure even with no completed orders, normal CR remains empty', async t => {
  const h = harness(t);
  await Promise.all([h.service.evaluateStalls(), h.service.evaluateStalls()]);
  assert.equal(h.state.row?.status, 'closed');
  assert.deepEqual(h.closes, [{ auth_token: 't', biz_status: 2, auto_switch: 2 }]);
  assert.equal(h.decisions.length, 1);
  assert.equal(h.decisions[0].completionRate, null);
  assert.equal(h.decisions[0].cancelled, 0);
  assert.deepEqual(h.state.row.orderIds.stalled, stalled);
  assert.equal(h.state.localChecks, 2);
  assert.equal(h.state.row.blockedUntil.toISOString(), '2026-12-23T10:00:00.000Z');
  assert.ok(activeCrClosureWhere(now).status.in.includes(h.state.row.status));
  await h.service.notify();
  assert.match(h.notices[0], /3 pedidos sin avance por más de 60 min/);
  assert.match(h.notices[0], /Sin pedidos finalizados/);
  assert.ok(stalled.every(id => h.notices[0].includes(id)));
  await h.service.evaluateStalls();
  assert.equal(h.closes.length, 1);
});

test('missing detail gives warning once, never a closure. A later pickup removes the third order', async t => {
  const h = harness(t);
  h.state.fail = true;
  await h.service.evaluateStalls();
  await h.service.evaluateStalls();
  assert.equal(h.notices.length, 1);
  assert.equal(h.decisions.length, 0);
  h.state.fail = false;
  h.state.progressed = true;
  await h.service.evaluateStalls();
  assert.equal(h.closes.length, 0);
  assert.equal(h.state.row, null);
});

test('recheck between claim and POST suppresses a closure when the third order advances', async t => {
  const h = harness(t);
  h.state.stopAfterClaim = true;
  await h.service.evaluateStalls();
  assert.equal(h.state.row?.status, 'suppressed');
  assert.equal(h.closes.length, 0);
});

test('disabled or reassigned on recheck never closes. No scans during quiet hours', async t => {
  const h = harness(t);
  await h.service.evaluateStalls(new Date('2026-12-23T10:30:00Z'));
  assert.equal(h.state.detailCalls, 0);
  h.state.canClose = false;
  await h.service.evaluateStalls();
  h.state.canClose = true;
  h.state.active = false;
  await h.service.evaluateStalls();
  assert.equal(h.decisions.length, 0);
  assert.equal(h.closes.length, 0);
});

test('a remote timeout protects the store, revalidates on retry and never repeats after progress', async t => {
  const h = harness(t);
  h.state.timeout = true;
  await h.service.evaluateStalls();
  assert.equal(h.state.row.status, 'unknown');
  h.state.timeout = false;
  h.state.progressed = true;
  await h.service.close(h.state.row.id);
  assert.equal(h.state.detailCalls, 6);
  assert.equal(h.closes.length, 1);
  assert.equal(h.state.row.status, 'unknown');
});

test('verification counts distinct IDs with enough fresh proof, not failed lookups', async t => {
  const h = harness(t);
  h.state.fail = true;
  const verified = await verifyStall('t', { ...evidence, stalled: [...stalled, ...stalled, '1007'] }, '0503', start);
  assert.equal(h.state.detailCalls, 4);
  assert.deepEqual(verified?.evidence.stalled, [stalled[0], stalled[2], '1007']);
});
