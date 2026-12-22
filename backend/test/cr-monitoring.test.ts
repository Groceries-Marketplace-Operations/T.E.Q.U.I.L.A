import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { ConfigService } from '@nestjs/config';
import { alertStalledOrders, preventiveSettings } from '../src/integrations/cr-stalled-orders';
import { StoreCrService } from '../src/integrations/store-cr.service';
import { CompletionRateService } from '../src/integrations/completion-rate.service';

const cut = new Date('2026-12-22T19:00:00Z');
const config = new ConfigService({ DCHAT_URL: 'https://alerts.invalid/', DCHAT_GROUP_ID: 'alerts',
  DCHAT_STORE_CLOSURE_GROUP_ID: 'closures', CR_STALL_ALERTS_ENABLED: 'true', CR_STALL_MINUTES: '12', CR_STALL_MIN_ORDERS: '4' });

test('incremental checks target only the matching app + shop, using the full operational day to decide', async () => {
  const end = new Date(+cut + 3 * 60_000);
  const brand = { id: 'b', applicationId: 'app', country: 'MX', brandName: 'Brand',
    crAutoClosureThreshold: 60, crAutoClosureMinOrders: 3, crAutoClosureConsecutiveCancellations: 0,
    shops: [
      { id: 'one', shopId: '1001', appShopId: 'S1', name: 'A' },
      { id: 'two', shopId: '1002', appShopId: 'S2', name: 'B' },
    ] };
  const decisions: any[] = [], requests: any[] = [];
  let scans = 0;
  const db: any = {
    $executeRaw: async () => 1,
    brand: { findMany: async () => [brand], findFirst: async () => brand },
    completionRateOrder: { findMany: async ({ where }: any) => {
      if (where.status) {
        scans++;
        assert.equal(+where.terminalTime.gte, +end - 120_000);
        assert.equal(+where.terminalTime.lt, +end);
        assert.ok(where.status.in.includes(922));
        assert.ok(!where.status.in.includes(901));
        return [{ applicationId: 'app', appShopId: 'S1', didiShopId: '1001' },
          { applicationId: 'other', appShopId: 'S2', didiShopId: '1002' }];
      }
      assert.deepEqual(where.OR[0].appShopId.in, ['S1']);
      assert.equal(where.terminalTime.gte.toISOString(), '2026-12-22T10:00:00.000Z');
      return [922, 922, 600, 170].map((status, i) => ({
        status, orderId: 'o' + i, appShopId: 'S1', didiShopId: '1001', terminalTime: new Date(+end - 60_000 - i * 500_000),
      })).concat([{ status: 600, orderId: 'mismatch', appShopId: 'S1', didiShopId: '1002', terminalTime: cut }]);
    } },
    storeCrClosure: { findMany: async () => requests, findUnique: async () => null, create: async ({ data }: any) => requests.push(data) },
    storeCrDecision: { create: async ({ data }: any) => decisions.push(data) },
  };
  db.$transaction = (fn: any) => fn(db);
  const service = new StoreCrService(db, config);
  await service.evaluateRecent(cut, cut);
  await service.evaluateRecent(new Date('2026-12-23T09:03:00Z'), new Date('2026-12-23T09:00:00Z'));
  assert.equal(scans, 0);
  await service.evaluateRecent(end, cut);
  assert.equal(scans, 1);
  assert.equal(requests.length, 1);
  assert.equal(requests[0].shopId, 'one');
  assert.equal(decisions[0].unknown, 1);
  assert.equal(decisions[0].completed, 1);
  assert.equal(decisions[0].cancelled, 2);
  assert.equal(decisions[0].reason, 'closure_requested');
});

test('no orders do not generate per-store transactions or empty history', async () => {
  const brand = { id: 'b', country: 'MX', applicationId: 'app', shops: [{ id: 's', appShopId: 'S1', shopId: '1' }] };
  let scans = 0, locks = 0;
  const db = { brand: { findMany: async () => [brand] },
    completionRateOrder: { findMany: async () => { scans++; return []; } },
    $transaction: async () => { locks++; } };
  const store = new StoreCrService(db as never, config);
  await store.evaluate(cut);
  await store.evaluate(cut);
  assert.equal(scans, 1);
  assert.equal(locks, 0);
});

test('closures process two distinct brands at most without competing for the same lock', async () => {
  const pending = ['a', 'a', 'b', 'c', 'c'].map((brandId, i) => ({ brandId, id: String(i) }));
  const service = new StoreCrService({
    storeCrClosure: { updateMany: async () => ({}), findMany: async () => pending },
  } as never, config);
  const active = new Set<string>();
  const processed: string[] = [];
  let conflict = false, peak = 0;
  service.close = async id => {
    const brandId = pending[Number(id)].brandId;
    if (active.has(brandId)) conflict = true;
    active.add(brandId);
    peak = Math.max(peak, active.size);
    await Promise.resolve();
    active.delete(brandId);
    processed.push(id);
  };
  await service.processPending(cut);
  assert.equal(peak, 2);
  assert.equal(conflict, false);
  assert.deepEqual(processed.sort(), pending.map(row => row.id));
});

test('a slow external lookup never blocks a pending closure or its own next tick', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: +cut });
  let dispatches = 0;
  let unblock!: () => void;
  const hold = new Promise<void>(resolve => { unblock = resolve; });
  const prisma = { brand: { findMany: async () => { await hold; return []; } } };
  const service = new CompletionRateService(prisma as never, config, { processPending: async () => { dispatches++; } } as never);
  const inProgress = service.refreshCancellations();
  await service.dispatchClosures();
  assert.equal(dispatches, 1);
  unblock();
  await inProgress;
});

test('preventive alerts separate Shopper, external and automatic, deduplicate by shop and never send a close', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: +cut });
  const db = { $queryRaw: async () => [{
    id: 'shop', name: 'Centro', appShopId: '123', brandName: 'Brand', oldest: new Date(+cut - 20 * 60_000),
    shopper: 2, automatic: 1, external: 1,
  }] };
  const seen = new Set<string>();
  const redis = { defineCommand: () => {}, runCommand: async (_: string, [key]: string[]) => {
    if (seen.has(key)) return null;
    seen.add(key);
    return 'OK';
  } };
  const queue = { client: Promise.resolve(redis), toKey: (id: string) => id };
  const messages: string[] = [];
  t.mock.method(global, 'fetch', async (url: string, init: RequestInit) => {
    assert.equal(url, 'https://alerts.invalid/alerts');
    messages.push(JSON.parse(String(init.body)).text);
    return new Response('{}', { status: 200 });
  });
  const service = new CompletionRateService(db as never, config, undefined, queue as never);
  await service.checkStalledOrders();
  await service.checkStalledOrders();
  assert.equal(messages.length, 1);
  assert.match(messages[0], /2 Shopper/);
  assert.match(messages[0], /1 con aceptación externa/);
  assert.match(messages[0], /1 con fallo de aceptación automática/);
  assert.match(messages[0], /12 min/);
  assert.match(messages[0], /No hay cierre/);
  assert.deepEqual([...seen], ['cr:stall:shop']);
});

test('stall configuration has a kill switch and conservative bounds', async () => {
  assert.deepEqual(preventiveSettings(config), { enabled: true, minutes: 12, minimum: 4 });
  const off = new ConfigService({ CR_STALL_ALERTS_ENABLED: 'false', CR_STALL_MINUTES: '0', CR_STALL_MIN_ORDERS: '1' });
  assert.deepEqual(preventiveSettings(off), { enabled: false, minutes: 15, minimum: 3 });
  await alertStalledOrders({} as never, off, {} as never, 'https://test.invalid');
});
