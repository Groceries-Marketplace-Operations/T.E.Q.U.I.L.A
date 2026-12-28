import 'reflect-metadata';
import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { ConfigService } from '@nestjs/config';
import { encrypt } from '../src/common/crypto.util';
import { StoreCrService, summarizeStoreOrders } from '../src/integrations/store-cr.service';
import { operationalDay, storeCrDecision, closureDestination, isCrClosureConflict } from '../src/integrations/store-cr.util';
import { OpeningTargetChanged, StoreOpeningGuardService } from '../src/integrations/store-opening-guard.service';
import { CompletionRateService } from '../src/integrations/completion-rate.service';
import { validate } from 'class-validator';
import { UpdateCompletionRateDto } from '../src/integrations/dto/update-completion-rate.dto';

const KEY = '42'.repeat(32);
const NOW = new Date('2026-10-29T18:00:00Z');
const config = new ConfigService({ APP_SECRET_ENCRYPTION_KEY: KEY, DCHAT_URL: 'https://dchat.example.test/', DCHAT_GROUP_ID: 'alerts', DCHAT_STORE_CLOSURE_GROUP_ID: 'closures' });
function clock() {
  const OriginalDate = Date;
  global.Date = class extends OriginalDate {
    constructor(value?: any) { super(value ?? NOW.getTime()); }
    static now() { return NOW.getTime(); }
  } as DateConstructor;
  return () => { global.Date = OriginalDate; };
}
function matches(row: any, where: any): boolean {
  return Object.entries(where).every(([key, value]: [string, any]) => {
    if (value instanceof Date) return +row[key] === +value;
    if (value === null || typeof value !== 'object') return row[key] === value;
    if (value.in && !value.in.includes(row[key])) return false;
    if ('lt' in value && !(row[key] < value.lt)) return false;
    if ('lte' in value && !(row[key] <= value.lte)) return false;
    if ('gt' in value && !(row[key] > value.gt)) return false;
    if ('gte' in value && !(row[key] >= value.gte)) return false;
    return true;
  });
}
function harness(initialStatus = 'pending') {
  const row: any = { id: 'closure', brandId: 'brand', shopId: 'shop', applicationId: 'app', appShopId: 's1', brandName: 'Brand', shopName: 'Shop',
    operationalStart: new Date('2026-10-29T10:00:00Z'), blockedUntil: new Date('2026-10-30T10:00:00Z'), evaluatedAt: NOW,
    completionRate: 0, threshold: 50, minOrders: 3, completed: 0, cancelled: 3, attempts: 0, status: initialStatus,
    notificationStatus: 'waiting', notificationAttempts: 0, updatedAt: NOW, createdAt: NOW, closedAt: null };
  const brand: any = { crAutoClosureConsecutiveCancellations: 0, id: 'brand', brandName: 'Brand', country: 'MX', applicationId: 'app', crAutoClosureEnabled: true, crAutoClosureThreshold: 50, crAutoClosureMinOrders: 3 };
  const shop: any = { id: 'shop', appShopId: 's1', shopId: '123', brandId: 'brand', name: 'Shop', brand };
  const app = { id: 'app', appId: '123', appSecret: encrypt('secret', KEY) };
  let orders: any[] = [0, 1, 2].map(i => ({ orderId: String(i), appShopId: 's1', status: 921, createdTime: new Date('2026-10-29T15:00:00Z'), terminalTime: new Date('2026-10-29T17:00:00Z') }));
  let rollback = false;
  const writes: any[] = [];
  function update(data: any) {
    for (const [key, value] of Object.entries(data)) row[key] = typeof value === 'object' && value !== null && 'increment' in value ? row[key] + (value as any).increment : value;
    return { ...row };
  }
  const prisma: any = {
    $executeRaw: async () => 1,
    application: { findFirst: async () => app },
    shop: { findFirst: async () => brand.crAutoClosureEnabled ? shop : null },
    completionRateOrder: { findMany: async () => orders },
    storeCrClosure: {
      findUnique: async () => ({ ...row, shop: { shopId: shop.shopId } }),
      findFirst: async ({ where }: any) => matches(row, where) ? { ...row } : null,
      findMany: async ({ where }: any) => matches(row, where) ? [{ ...row }] : [],
      update: async ({ data }: any) => update(data),
      updateMany: async ({ where, data }: any) => { if (!matches(row, where)) return { count: 0 }; update(data); return { count: 1 }; },
    },
  };
  prisma.$transaction = async (fn: any) => {
    const before = structuredClone(row);
    try { const result = await fn(prisma); if (rollback) throw new Error('commit failed'); return result; }
    catch (error) { Object.assign(row, before); throw error; }
  };
  return { row, brand, shop, prisma, writes, service: new StoreCrService(prisma, config), failCommit: () => { rollback = true; }, setOrders: (value: any[]) => { orders = value; } };
}
function fakeDidi(h: ReturnType<typeof harness>, result: 'ok' | 'reject' | 'timeout' = 'ok') {
  return async (input: any, init?: RequestInit) => {
    const url = String(input);
    if (url.includes('/authtoken/refresh')) return new Response(JSON.stringify({ errno: 0, data: { refresh_token: 'r' } }));
    if (url.includes('/authtoken/get')) return new Response(JSON.stringify({ errno: 0, data: { auth_token: 't' } }));
    if (url.includes('/shop/detail')) return Response.json({ errno: 0, data: { shop_id: '123', app_shop_id: 's1', biz_status: 1 } });
    h.writes.push({ url, body: JSON.parse(String(init?.body)) });
    if (result === 'timeout') throw new Error('timeout');
    return new Response(JSON.stringify({ errno: result === 'ok' ? 0 : 10001 }));
  };
}

test('operational day rolls at 04:00 locally, not midnight, for MX, CO and CR', () => {
  for (const country of ['MX', 'CR']) {
    assert.equal(operationalDay(country, new Date('2026-10-29T09:59:59Z')).start.toISOString(), '2026-10-28T10:00:00.000Z');
    assert.equal(operationalDay(country, new Date('2026-10-29T10:00:00Z')).end.toISOString(), '2026-10-30T10:00:00.000Z');
  }
  assert.equal(operationalDay('CO', new Date('2026-10-29T08:59:59Z')).start.toISOString(), '2026-10-28T09:00:00.000Z');
  assert.equal(operationalDay('CO', new Date('2026-10-29T09:00:00Z')).start.toISOString(), '2026-10-29T09:00:00.000Z');
});

test('low CR closure requires confirmed volume and a rate strictly below the threshold', () => {
  assert.equal(storeCrDecision(1, 1, 0, 50, 3).reason, 'insufficient_orders');
  assert.equal(storeCrDecision(2, 2, 0, 50, 3).reason, 'healthy');
  assert.equal(storeCrDecision(3, 1, 0, 50, 3).reason, 'healthy');
  assert.equal(storeCrDecision(0, 3, 1, 50, 3).reason, 'closure_requested');
  assert.equal(storeCrDecision(0, 2, 1, 50, 3).reason, 'incomplete');
  assert.deepEqual(storeCrDecision(2, 2, 1, 50, 3), { cr: 50, reason: 'incomplete' });
  assert.deepEqual(storeCrDecision(0, 0, 3, 50, 3), { cr: null, reason: 'incomplete' });
  assert.equal(storeCrDecision(0, 0, 0, 50, 3).cr, null);
  assert.equal(storeCrDecision(0, 1, 0, 0, 1).reason, 'healthy');
});

test('store statistics reuse cancellation exclusions and preserve order IDs', () => {
  const base = { createdTime: new Date(0), terminalTime: new Date(300_000) };
  const stats = summarizeStoreOrders([
    { ...base, orderId: '9223372036854775807', status: 600 },
    { ...base, orderId: '2', status: 901 },
    { ...base, orderId: '3', status: 901, terminalTime: new Date(299_999) },
    { ...base, orderId: '4', status: 170 },
  ]);
  assert.deepEqual([stats.completed, stats.cancelled, stats.unknown], [1, 0, 1]);
  assert.deepEqual(stats.orderIds.cancelled, []);
  assert.deepEqual(stats.orderIds.unknown, ['4']);
  assert.deepEqual(stats.orderIds.completed, ['9223372036854775807']);
});

test('excluded cancellations cannot trigger a closure or satisfy its minimum volume', () => {
  const base = { createdTime: new Date(0), terminalTime: new Date(3600_000) };
  const excluded = Array.from({ length: 10 }, (_, i) => ({ ...base, orderId: `excluded-${i}`, status: 901 }));
  const completed = [{ ...base, orderId: 'finished', status: 600 }];
  const stats = summarizeStoreOrders([...completed, ...excluded]);
  assert.equal(storeCrDecision(stats.completed, stats.cancelled, stats.unknown, 50, 1).reason, 'healthy');
  assert.equal(storeCrDecision(stats.completed, stats.cancelled, stats.unknown, 50, 3).reason, 'insufficient_orders');
  const eligible = summarizeStoreOrders([902, 921, 922, 923, 961, 971, 981].map(status => ({ ...base, orderId: String(status), status })));
  assert.equal(eligible.cancelled, 7);
  assert.equal(storeCrDecision(eligible.completed, eligible.cancelled, eligible.unknown, 50, 3).reason, 'closure_requested');
});

function streakOrders() {
  // Reverse provider arrival order. IDs are intentionally outside JS safe integer range.
  return Array.from({ length: 15 }, (_, i) => ({
    orderId: String(9223372036854775807n - BigInt(i)), appShopId: 's1',
    createdTime: null, terminalTime: new Date(NOW.getTime() - (15 - i) * 60_000),
    status: i < 11 ? 600 : [902, 921, 922, 981][i - 11],
  })).reverse();
}

test('only the latest consecutive valid cancellations can override healthy CR, independently of minimum volume', () => {
  const orders = streakOrders();
  const stats = summarizeStoreOrders(orders);
  assert.equal(stats.consecutiveCount, 4);
  assert.deepEqual(stats.orderIds.cancelled, orders.slice(0, 4).map(o => o.orderId));
  assert.equal(storeCrDecision(11, 4, 0, 60, 3, 4, 3).reason, 'closure_requested');
  assert.equal(storeCrDecision(11, 4, 0, 60, 3, 4, 0).reason, 'healthy');
  assert.equal(storeCrDecision(11, 4, 0, 60, 3, 4, 5).reason, 'healthy');
  assert.equal(storeCrDecision(11, 4, 0, 60, 16, 4, 3).reason, 'closure_requested');
  assert.equal(storeCrDecision(0, 2, 0, 60, 5, 2, 3).reason, 'insufficient_orders');
  assert.equal(storeCrDecision(0, 3, 0, 60, 5, 3, 3).reason, 'closure_requested');
  assert.equal(storeCrDecision(3, 2, 0, 60, 3, 2, 3).reason, 'healthy');
  assert.equal(storeCrDecision(2, 2, 0, 60, 4, 0, 3).reason, 'closure_requested');
  assert.equal(storeCrDecision(11, 4, 1, 60, 3, 4, 3).reason, 'closure_requested');
  for (const status of [600, 901, 170]) {
    orders[2].status = status;
    assert.equal(summarizeStoreOrders(orders).consecutiveCount, 2);
  }
});

test('closure revalidates the streak and snapshots the exact order IDs and rules at the time of the write', async () => {
  const restore = clock(), originalFetch = global.fetch;
  try {
    for (const recovered of [false, true]) {
      const h = harness();
      h.brand.crAutoClosureConsecutiveCancellations = 3;
      h.brand.crAutoClosureThreshold = 60;
      h.brand.crAutoClosureMinOrders = 20;
      const orders = streakOrders();
      if (recovered) orders[0].status = 600;
      h.setOrders(orders);
      global.fetch = fakeDidi(h);
      await h.service.close('closure');
      assert.equal(h.writes.length, recovered ? 0 : 1);
      assert.equal(h.row.status, recovered ? 'suppressed' : 'closed');
      if (!recovered) {
        assert.equal(h.row.consecutiveCount, 4);
        assert.equal(h.row.consecutiveLimit, 3);
        assert.equal(h.row.completionRate.toFixed(2), '73.33');
        assert.deepEqual(h.row.orderIds.cancelled, orders.slice(0, 4).map(o => o.orderId));
        assert.deepEqual(h.row.orderIds.completed, orders.slice(4).map(o => o.orderId));
        await h.service.notify();
        assert.match(h.writes[1].body.text, /Cancelaciones consecutivas/);
      }
    }
  } finally { global.fetch = originalFetch; restore(); }
});

test('closure notification uses its own group and does not fall back to the alert group', () => {
  assert.equal(new StoreCrService({} as any, config).destination(), 'https://dchat.example.test/closures');
  assert.equal(new StoreCrService({} as any, new ConfigService({ DCHAT_URL: 'https://dchat.example.test/', DCHAT_GROUP_ID: 'alerts' })).destination(), null);
  assert.equal(closureDestination('http://example.test/', 'closures'), null);
});

test('closure inputs reject null, out-of-range thresholds and invalid minimum counts', async () => {
  const base = { crAlertsEnabled: false, crBaselineCancelRate: 10, crDeviationPoints: 15, crMinOrders: 10 };
  for (const extra of [{ crAutoClosureEnabled: null }, { crAutoClosureThreshold: null }, { crAutoClosureThreshold: -1 },
    { crAutoClosureThreshold: 101 }, { crAutoClosureMinOrders: 0 }, { crAutoClosureMinOrders: 1.5 },
    { crAutoClosureConsecutiveCancellations: -1 }, { crAutoClosureConsecutiveCancellations: 1.5 }, { crAutoClosureConsecutiveCancellations: null }]) {
    assert.ok((await validate(Object.assign(new UpdateCompletionRateDto(), base, extra))).length);
  }
  assert.equal((await validate(Object.assign(new UpdateCompletionRateDto(), base, { crAutoClosureEnabled: true, crAutoClosureThreshold: 0, crAutoClosureMinOrders: 1 }))).length, 0);
});

test('pending closure from an expired operational day never sends OFF', async () => {
  const restore = clock(), originalFetch = global.fetch, h = harness();
  h.row.blockedUntil = NOW;
  global.fetch = fakeDidi(h);
  try {
    await h.service.processPending(NOW);
    assert.equal(h.row.status, 'expired');
    assert.equal(h.writes.length, 0);
  } finally { global.fetch = originalFetch; restore(); }
});

test('stale in-flight closure at the attempt limit becomes uncertain and schedules a truthful notification', async () => {
  const restore = clock(), h = harness('closing');
  h.row.updatedAt = new Date(NOW.getTime() - 121_000);
  h.row.attempts = 3;
  try {
    await h.service.processPending(NOW);
    assert.equal(h.row.status, 'unknown');
    assert.equal(h.row.notificationStatus, 'pending');
    assert.equal(h.writes.length, 0);
  } finally { restore(); }
});

test('DiDi is closed with the original static payload, only a successful response confirms it, and duplicates do not resend', async () => {
  const restore = clock(), originalFetch = global.fetch;
  const h = harness();
  global.fetch = fakeDidi(h);
  try {
    await Promise.all([h.service.close('closure'), h.service.close('closure')]);
    assert.equal(h.writes.length, 1);
    assert.deepEqual(h.writes[0].body, { auth_token: 't', biz_status: 2, auto_switch: 2 });
    assert.equal(h.row.status, 'closed');
    assert.ok(h.row.closedAt);
    assert.equal(h.row.notificationStatus, 'pending');
    await h.service.close('closure');
    assert.equal(h.writes.length, 1);
  } finally { global.fetch = originalFetch; restore(); }
});

test('provider rejection retries at most three times and never reports a confirmed closure', async () => {
  const restore = clock(), originalFetch = global.fetch, h = harness();
  global.fetch = fakeDidi(h, 'reject');
  try {
    for (let i = 0; i < 4; i++) await h.service.close('closure');
    assert.equal(h.writes.length, 3);
    assert.equal(h.row.status, 'failed');
    assert.equal(h.row.closedAt, null);
    assert.equal(h.row.notificationStatus, 'pending');
  } finally { global.fetch = originalFetch; restore(); }
});

test('a previous OFF is reconciled by identity and state before deciding whether a second POST is safe', async () => {
  const restore = clock(), originalFetch = global.fetch;
  try {
    for (const [detail, status] of [
      [{ shop_id: '123', app_shop_id: 's1', biz_status: 2 }, 'observed_closed'],
      [{ shop_id: '123', app_shop_id: 'wrong', biz_status: 1 }, 'unknown'],
      [{ shop_id: 'wrong', app_shop_id: 's1', biz_status: 1 }, 'unknown'],
      [{ shop_id: '123', app_shop_id: 's1', biz_status: 9 }, 'unknown'],
      [null, 'unknown'],
    ] as const) {
      const h = harness();
      global.fetch = fakeDidi(h, 'timeout');
      await h.service.close('closure');
      const provider = fakeDidi(h);
      let reads = 0;
      global.fetch = async (input, init) => {
        if (!String(input).includes('/shop/detail')) return provider(input, init);
        reads++;
        assert.equal(h.row.status, 'unknown');
        return Response.json({ errno: detail ? 0 : 10005, data: detail });
      };
      await h.service.close('closure');
      assert.equal(h.row.status, status);
      assert.equal(h.row.closedAt, null);
      assert.equal(reads, 1);
      assert.equal(h.writes.length, 1);
      if (status === 'observed_closed') {
        await h.service.close('closure');
        assert.equal(h.row.notificationStatus, 'pending');
        assert.equal(h.writes.length, 1);
        assert.equal(reads, 1);
      }
    }
  } finally { global.fetch = originalFetch; restore(); }
});

test('three authorization failures and temporary limits notify once without disclosing provider responses', async () => {
  const restore = clock(), originalFetch = global.fetch;
  try {
    for (const [errno, expected] of [[10101, /Autorización/], [10005, /Límite temporal/]] as const) {
      const h = harness();
      const notices: string[] = [];
      let attempts = 0;
      global.fetch = async (input, init) => {
        const url = new URL(String(input));
        if (url.pathname === '/closures') {
          notices.push(JSON.parse(String(init?.body)).text);
          return Response.json({});
        }
        assert.equal(url.pathname, '/v1/auth/authtoken/refresh');
        attempts++;
        return Response.json({ errno, errmsg: 'untrusted provider response' });
      };
      for (let n = 0; n < 4; n++) await h.service.close('closure');
      assert.equal(attempts, 3);
      assert.equal(h.row.status, 'failed');
      assert.equal(h.row.notificationStatus, 'pending');
      h.row.notificationStatus = 'waiting'; // Also repair a missed final notification on the normal sweep.
      await h.service.processPending(NOW);
      await h.service.notify();
      await h.service.notify();
      assert.equal(attempts, 3);
      assert.equal(notices.length, 1);
      assert.match(notices[0], expected);
      assert.match(notices[0], /agotaron los 3 intentos/);
      assert.doesNotMatch(notices[0], /untrusted provider response/);
    }
  } finally { global.fetch = originalFetch; restore(); }
});

test('ambiguous provider timeout remains protected and a later explicit rejection cannot erase that uncertainty', async () => {
  const restore = clock(), originalFetch = global.fetch, h = harness();
  global.fetch = fakeDidi(h, 'timeout');
  try {
    await h.service.close('closure');
    assert.equal(h.row.status, 'unknown');
    assert.deepEqual(h.row.orderIds.cancelled, ['2', '1', '0']);
    global.fetch = fakeDidi(h, 'reject');
    await h.service.close('closure');
    assert.equal(h.row.status, 'unknown');
    assert.equal(h.row.closedAt, null);
  } finally { global.fetch = originalFetch; restore(); }
});

test('a failed DB commit after provider acceptance records an uncertain outcome', async () => {
  const restore = clock(), originalFetch = global.fetch, h = harness();
  global.fetch = fakeDidi(h); h.failCommit();
  try {
    await h.service.close('closure');
    assert.equal(h.writes.length, 1);
    assert.equal(h.row.status, 'unknown');
    assert.equal(h.row.closedAt, null);
  } finally { global.fetch = originalFetch; restore(); }
});

test('closure revalidation ignores pending orders in CR and never joins streaks across one', async () => {
  const restore = clock(), originalFetch = global.fetch;
  try {
    for (const { statuses, expected, streak } of [
      // Latest first. An unresolved order cannot veto an independently confirmed low CR.
      { statuses: [170, ...Array(9).fill(922), ...Array(4).fill(160)], expected: 'closed', streak: 0 },
      { statuses: [922, 922, 922, 922, 170], expected: 'closed', streak: 4 },
      { statuses: [922, 922, 170, 922, 922], expected: 'suppressed', streak: 2 },
    ]) {
      const h = harness();
      h.brand.crAutoClosureThreshold = 65;
      h.brand.crAutoClosureMinOrders = 10;
      h.brand.crAutoClosureConsecutiveCancellations = 4;
      const orders = statuses.map((status, i) => ({
        orderId: String(i), status, createdTime: null, terminalTime: new Date(+NOW - (i + 1) * 60_000),
      }));
      assert.equal(summarizeStoreOrders(orders).consecutiveCount, streak);
      h.setOrders(orders);
      global.fetch = fakeDidi(h);
      await h.service.close('closure');
      assert.equal(h.row.status, expected);
      assert.equal(h.writes.length, expected === 'closed' ? 1 : 0);
      if (expected === 'closed') {
        assert.deepEqual(h.row.orderIds.unknown, [String(statuses.indexOf(170))]);
        assert.equal(h.row.completed + h.row.cancelled, statuses.length - 1);
      }
    }
  } finally { global.fetch = originalFetch; restore(); }
});

test('disabled configuration, recovered CR, only unresolved orders or a changed day prevents a provider write', async () => {
  const restore = clock(), originalFetch = global.fetch;
  try {
    for (const kind of ['disabled', 'recovered', 'incomplete', 'new-day']) {
      const h = harness(); global.fetch = fakeDidi(h);
      if (kind === 'disabled') h.brand.crAutoClosureEnabled = false;
      if (kind === 'recovered') h.setOrders([0, 1, 2].map(i => ({ orderId: String(i), status: 600 })));
      if (kind === 'incomplete') h.setOrders([{ orderId: '1', status: 170 }]);
      if (kind === 'new-day') h.row.operationalStart = new Date('2026-10-28T10:00:00Z');
      await h.service.close('closure');
      assert.equal(h.writes.length, 0, kind);
      assert.equal(h.row.status, 'suppressed', kind);
    }
  } finally { global.fetch = originalFetch; restore(); }
});

test('Auto Open blocks pending, failed, confirmed, observed and uncertain closures until day end', async () => {
  const restore = clock();
  let calls = 0;
  const closure: any = { shopId: 'shop', status: 'closed', operationalStart: new Date('2026-10-29T10:00:00Z'), blockedUntil: new Date('2026-10-30T10:00:00Z') };
  const tx: any = { $executeRaw: async () => 1, $queryRaw: async () => [{ id: 'shop' }],
    storeEmergency: { findFirst: async () => null }, storeCrClosure: { findFirst: async ({ where }: any) => matches(closure, where) ? closure : null } };
  const guard = new StoreOpeningGuardService({ $transaction: (fn: any) => fn(tx) } as any);
  const permit = () => guard.withOpeningPermit({ shopId: 'shop', operation: 'auto_open',
    expected: { shopId: '123', appShopId: 's1', brandId: 'brand', applicationId: 'app', appId: '12345' },
    execute: async () => { calls++; } });
  try {
    for (const status of ['pending', 'closing', 'closed', 'unknown', 'failed', 'observed_closed']) {
      closure.status = status;
      await assert.rejects(permit, error => isCrClosureConflict(error));
    }
    assert.equal(calls, 0);
    closure.blockedUntil = NOW;
    await permit();
    assert.equal(calls, 1, 'Auto Open can open when protection expires; closure service never opens');
  } finally { restore(); }
});

test('Auto Open rechecks every token binding after the brand lock, rejects a move and never follows it', async () => {
  const expected = { brandId: 'b', applicationId: 'app', appId: '654', shopId: '123', appShopId: '001' };
  let live = { ...expected };
  const calls: string[] = [];
  const tx = {
    $executeRaw: async () => calls.push('lock'),
    storeEmergency: { findFirst: async () => null },
    storeCrClosure: { findFirst: async () => null },
    $queryRaw: async (sql: TemplateStringsArray, ...values: string[]) => {
      calls.push('check');
      assert.match(sql.join('?'), /FOR SHARE OF s, b, a NOWAIT/);
      assert.match(sql.join('?'), /s.deleted_at IS NULL AND b.deleted_at IS NULL AND a.deleted_at IS NULL/);
      assert.deepEqual(values, ['store', '123', '001', 'b', 'app', '654']);
      return Object.values(live).every(id => values.includes(id)) ? [{ id: 'store' }] : [];
    },
  };
  const guard = new StoreOpeningGuardService({ $transaction: (fn: (tx: unknown) => Promise<unknown>) => fn(tx) } as never);
  const permit = () => guard.withOpeningPermit({ shopId: 'store', operation: 'auto_open', expected,
    execute: async () => calls.push('post') });
  for (const field of Object.keys(expected)) {
    live = { ...expected, [field]: 'changed' };
    await assert.rejects(permit(), OpeningTargetChanged);
    assert.deepEqual(calls.splice(0), ['lock', 'lock', 'check']);
  }
  live = expected;
  await permit();
  assert.deepEqual(calls, ['lock', 'lock', 'check', 'post']);
});

test('closure notification retries without reissuing the close and labels uncertain outcomes accurately', async () => {
  const restore = clock(), originalFetch = global.fetch, h = harness('unknown');
  h.row.notificationStatus = 'pending';
  let calls = 0;
  global.fetch = async (url, init) => {
    assert.equal(String(url), 'https://dchat.example.test/closures');
    assert.match(JSON.parse(String(init?.body)).text, /sin confirmar/);
    calls++;
    return new Response('', { status: calls === 1 ? 503 : 200 });
  };
  try {
    await h.service.notify(); assert.equal(h.row.notificationStatus, 'failed');
    await h.service.notify(); assert.equal(h.row.notificationStatus, 'sent');
    await h.service.notify(); assert.equal(calls, 2);
    assert.equal(h.row.attempts, 0);
  } finally { global.fetch = originalFetch; restore(); }
});

test('closure configuration can be enabled with brand alerts off, but requires the dedicated group', async () => {
  const actor = { id: 'actor', email: 'editor@example.com' };
  const audits: any[] = [];
  const brandConfigChange = { create: async ({ data }: any) => audits.push(data) };
  const brand: any = { id: 'brand', crAutoClosureEnabled: false, application: { orderWebhookCreatedAt: NOW, orderWebhookTokenHash: 'hash' } };
  const appConfigOption = { findUnique: async () => null, upsert: async () => ({}) };
  const prisma: any = { brandConfigChange, appConfigOption, brand: { findFirst: async () => ({ ...brand }), update: async ({ data }: any) => Object.assign(brand, data) }, $executeRaw: async () => 1 };
  prisma.$transaction = (fn: any) => fn(prisma);
  const dto = { crAlertsEnabled: false, crBaselineCancelRate: 10, crDeviationPoints: 15, crMinOrders: 10, crAutoClosureEnabled: true, crAutoClosureThreshold: 50, crAutoClosureMinOrders: 3 };
  await assert.rejects(() => new CompletionRateService(prisma, new ConfigService()).update('brand', dto, actor));
  await new CompletionRateService(prisma, config).update('brand', dto, actor);
  assert.equal(audits[0].actorEmail, actor.email);
  assert.deepEqual(audits[0].changes.find((x: any) => x.field === 'crAutoClosureEnabled'),
    { field: 'crAutoClosureEnabled', previous: false, current: true });
  assert.equal(brand.crAutoClosureEnabled, true);
  assert.equal(brand.crAlertsEnabled, false);
});

test('store history searches across pages within the brand and returns the stored IDs', async () => {
  const h = harness();
  const orderIds = { completed: [], cancelled: ['9223372036854775807'], unknown: [] };
  h.prisma.storeCrClosure.findMany = async (query: any) => {
    assert.equal(query.where.brandId, 'brand');
    assert.equal(query.where.OR[1].appShopId.contains, 'REF');
    assert.equal(query.skip, 100);
    assert.equal(query.take, 101);
    return Array.from({ length: 101 }, () => ({ ...h.row, orderIds }));
  };
  const history = await h.service.history('brand', { page: 2, view: 'closures', search: ' REF ' });
  assert.equal(history.hasMore, true);
  assert.equal(history.decisions.length, 0);
  assert.equal(history.closures.length, 100);
  assert.deepEqual(history.closures[0].orderIds, orderIds);
});

test('evaluation is per store over the operational day, isolated to the application and deduplicated for the day', async () => {
  const restore = clock();
  const shops = [{ id: 'good', shopId: '1', appShopId: 's1', name: 'Good' }, { id: 'bad', shopId: '2', appShopId: 's2', name: 'Bad' }];
  const brand = { id: 'brand', brandName: 'Brand', country: 'MX', applicationId: 'app', crAutoClosureThreshold: 50, crAutoClosureMinOrders: 20, crAutoClosureConsecutiveCancellations: 3, shops };
  shops.push({ id: 'empty', shopId: '3', appShopId: 's3', name: 'Empty' });
  const decisions: any[] = [], closures: any[] = [];
  let query: any;
  const prisma: any = {
    $executeRaw: async () => 1,
    brand: { findMany: async () => [brand], findFirst: async () => brand },
    completionRateOrder: { findMany: async (args: any) => {
      query = args;
      return [
        ...Array.from({ length: 3 }, (_, i) => ({ orderId: String(i), appShopId: 's1', status: 600 })),
        ...streakOrders().map(order => ({ ...order, appShopId: 's2' })),
        { orderId: 'pending', appShopId: 's2', status: 170, terminalTime: new Date(+NOW - 30 * 60_000) },
      ];
    } },
    storeCrDecision: { createMany: async ({ data }: any) => decisions.push(...data), create: async ({ data }: any) => decisions.push(data) },
    storeCrClosure: { findMany: async () => closures, findUnique: async ({ where }: any) => closures.find(c => c.shopId === where.shopId_operationalStart.shopId) ?? null, create: async ({ data }: any) => closures.push(data) },
  };
  prisma.$transaction = (fn: any) => fn(prisma);
  try {
    const service = new StoreCrService(prisma, config);
    await service.evaluate(NOW);
    await service.evaluate(NOW);
    await service.evaluate(new Date(NOW.getTime() + 900_000));
    assert.equal(decisions.length, 3);
    assert.equal(decisions.some(row => row.shopId === 'empty'), false);
    assert.equal(decisions.filter(row => row.shopId === 'good').length, 1, 'unchanged history is compacted');
    assert.equal(closures.length, 1);
    assert.equal(closures[0].shopId, 'bad');
    assert.equal(closures[0].completionRate.toFixed(2), '73.33');
    assert.equal(closures[0].consecutiveCount, 4);
    assert.equal(closures[0].consecutiveLimit, 3);
    assert.deepEqual(closures[0].orderIds, decisions[0].orderIds);
    assert.equal(decisions[0].reason, 'closure_requested');
    assert.equal(decisions[0].unknown, 1);
    assert.deepEqual(closures[0].orderIds.unknown, ['pending']);
    assert.equal(decisions[1].reason, 'insufficient_orders');
    assert.equal(decisions[2].reason, 'already_requested_today');
    assert.equal(query.where.applicationId, 'app');
    assert.equal(query.where.terminalTime.gte.toISOString(), '2026-10-29T10:00:00.000Z');
    assert.ok(query.where.terminalTime.lt, 'half-open window does not count boundary orders twice');
    assert.equal(closures[0].blockedUntil.toISOString(), '2026-10-30T10:00:00.000Z');
  } finally { restore(); }
});
