import { strict as assert } from 'node:assert';
import { test, type TestContext } from 'node:test';
import { encrypt } from '../src/common/crypto.util';
import { pools } from '../src/prisma/pool-control';
import { AutoOpenLimits } from '../src/integrations/auto-open-limits';
import { AutoOpenVerificationProcessor } from '../src/integrations/auto-open-verification.processor';
import { BATCH_SIZE } from '../src/queue/handlers/didi-food.util';

function gate() {
  let open!: () => void;
  const wait = new Promise<void>(resolve => { open = resolve; });
  return { wait, open };
}

function fixture(t: TestContext, sizes: Record<string, number>, onDetail: (shop: string) => Promise<void>) {
  const rows = Object.entries(sizes).flatMap(([brandRunId, total]) =>
    Array.from({ length: total }, (_, i) => ({ brandRunId, shopId: brandRunId + i,
      appShopId: brandRunId + i, outcome: 'pending' })));
  const key = 'ca'.repeat(32);
  const visited: string[] = [], methods: string[] = [], finished: string[] = [];
  const checkpoints: number[] = [];
  let active = 0, peak = 0;
  t.mock.method(global, 'fetch', async (input: string | URL, init: RequestInit) => {
    const url = new URL(input);
    methods.push(init.method ?? 'GET');
    if (url.pathname.endsWith('/authtoken/refresh')) {
      return Response.json({ errno: 0, data: { refresh_token: 'refresh' } });
    }
    if (url.pathname.endsWith('/authtoken/get')) {
      return Response.json({ errno: 0, data: { auth_token: url.searchParams.get('app_shop_id') } });
    }
    assert.ok(url.pathname.endsWith('/shop/detail'));
    const shop = url.searchParams.get('auth_token')!;
    visited.push(shop);
    peak = Math.max(peak, ++active);
    try { await onDetail(shop); }
    finally { active--; }
    return Response.json({ errno: 0, data: { shop_id: shop, app_shop_id: shop, biz_status: 1 } });
  });
  const db = {
    autoOpenExecution: {
      findUnique: async ({ where: { id } }: any) => {
        const pending = rows.filter(row => row.brandRunId === id && row.outcome === 'pending').length;
        const counters = { shopsPendingVerification: pending, shopsOpened: sizes[id] - pending, shopsFailed: 0 };
        return { ...counters, id, status: 'running', dryRun: false, totalBrands: 1,
          progressPercent: 50, verificationStartedAt: new Date(), brandRuns: [
            { ...counters, id, brandId: id, brandName: id, status: 'done' },
          ] };
      },
      update: async ({ data }: any) => { checkpoints.push(data.shopsPendingVerification); },
    },
    autoOpenBrandExecution: { update: async () => ({}) },
    brand: { findFirst: async ({ where: { id } }: any) => ({
      application: { appId: id, appSecret: encrypt('demo', key) },
    }) },
    autoOpenShopResult: {
      findMany: async ({ where, take }: any) => {
        assert.equal(where.outcome, 'pending');
        assert.equal(take, BATCH_SIZE);
        return rows.filter(row => row.brandRunId === where.brandRunId && row.outcome === 'pending').slice(0, take);
      },
      update: async ({ where, data }: any) => {
        const row = rows.find(row => row.shopId === where.brandRunId_shopId.shopId);
        assert.ok(row && row.outcome === 'pending' && where.outcome === 'pending');
        Object.assign(row, data);
      },
    },
    $transaction: (ops: Promise<unknown>[]) => Promise.all(ops),
  };
  const verifier = new AutoOpenVerificationProcessor(db as never, { get: () => key } as never, {
    limits: new AutoOpenLimits(), reconcileExecution: async (id: string) => { finished.push(id); },
  } as never);
  const run = (executionId: string) => verifier.process({ data: { executionId } } as never);
  return { run, visited, finished, checkpoints, methods, peak: () => peak, rows };
}

test('slow OXXO reads leave room for Mexico and duplicate jobs share one verification', async t => {
  const bothBusy = gate(), release = gate();
  let blocked = 0;
  const value = fixture(t, { oxxo: 3, mx: 2 }, async shop => {
    if (!shop.startsWith('oxxo')) return;
    if (++blocked === 2) bothBusy.open();
    await release.wait;
  });
  const first = value.run('oxxo');
  const duplicate = value.run('oxxo');
  await bothBusy.wait;
  try {
    await value.run('mx');
    assert.deepEqual(value.finished, ['mx']);
    assert.equal(value.peak(), 3);
  } finally { release.open(); }
  await Promise.all([first, duplicate]);
  assert.deepEqual(value.finished, ['mx', 'oxxo']);
  assert.equal(value.visited.length, 5);
  assert.equal(new Set(value.visited).size, 5);
  assert.ok(value.rows.every(row => row.outcome === 'opened'));
  assert.ok(value.methods.every(method => method === 'GET'));
});

test('a slow first GET does not hold the rest of the batch or replay previously verified stores', async t => {
  const last = gate(), release = gate();
  const value = fixture(t, { mx: 6 }, async shop => {
    if (shop === 'mx1') await release.wait;
    if (shop === 'mx5') last.open();
  });
  value.rows[0].outcome = 'opened';
  const running = value.run('mx');
  await last.wait;
  release.open();
  await running;
  assert.equal(value.peak(), 2);
  assert.deepEqual(value.checkpoints, [0]);
  assert.deepEqual(value.visited.sort(), ['mx1', 'mx2', 'mx3', 'mx4', 'mx5']);
  assert.ok(value.methods.every(method => method === 'GET'));
});

test('order pressure serializes secondary GETs across both pools and loses no pending results', async t => {
  t.mock.getter(pools.orders, 'pressured', () => true);
  const value = fixture(t, { mx: 2, oxxo: 2 }, async () => {
    await new Promise(resolve => setTimeout(resolve, 5));
  });
  await Promise.all([value.run('mx'), value.run('oxxo')]);
  assert.equal(value.peak(), 1);
  assert.ok(value.rows.every(row => row.outcome === 'opened'));
  assert.ok(value.methods.every(method => method === 'GET'));
});

test('a verification checkpoint spans at most one batch, even on later redelivery', async t => {
  const value = fixture(t, { mx: BATCH_SIZE + 1 }, async () => {});
  await value.run('mx');
  await value.run('mx');
  assert.deepEqual(value.checkpoints, [1, 0]);
  assert.equal(value.visited.length, BATCH_SIZE + 1);
  assert.ok(value.methods.every(method => method === 'GET'));
});
