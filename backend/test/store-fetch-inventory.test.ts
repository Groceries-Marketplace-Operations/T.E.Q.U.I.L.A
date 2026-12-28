import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { readStoreDetails } from '../src/shops/read-store-details';
import { inventoryCoordinate, planStoreUpdates } from '../src/shops/inventory-write-plan';
import { verifiedShopBrand } from '../src/shops/didi-shop-brand';
import { CatalogSyncService } from '../src/catalog/catalog-sync.service';
import { AutoFetchProcessor } from '../src/integrations/auto-fetch.processor';

const mapped = (i: number) => ({ shopId: String(1000 + i), appShopId: '00' + i });
const rows = Array.from({ length: 6 }, (_, i) => mapped(i));
const ok = (data: object) => Response.json({ errno: 0, data });

test('fetch defers 10005 and HTTP 429 together, never retries 10101 and caps transient retries', async t => {
  const calls: Record<string, number> = {};
  const delays: number[] = [];
  const signals: boolean[] = [];
  t.mock.method(globalThis, 'fetch', async (input: string, opts: RequestInit) => {
    signals.push(!!opts.signal);
    const url = new URL(input);
    const code = (url.searchParams.get('app_shop_id') ?? url.searchParams.get('auth_token'))!;
    if (url.pathname.endsWith('/refresh')) {
      calls[code] = (calls[code] ?? 0) + 1;
      if (code === '002') return Response.json({ errno: 10101, errmsg: 'SECRET' });
      if (code === '004' && calls[code] === 1) return new Response('', { status: 429 });
      return ok({ refresh_token: 'test' });
    }
    if (url.pathname.endsWith('/get')) return ok({ auth_token: code });
    if (code === '003') return new Response('unavailable', { status: 503 });
    if (calls[code] === 1 && code === '000') return Response.json({ errno: '10005' });
    if (calls[code] === 1 && code === '001') return new Response('too many', { status: 429 });
    return ok({ brand_id: '10' });
  });
  const result = await readStoreDetails('app', 'fixture', rows, undefined, async ms => { delays.push(ms); });
  assert.equal(result.details.length, 4);
  assert.equal(result.failures, 2);
  assert.equal(result.rateLimited, 3);
  assert.equal(result.recovered, 3);
  assert.equal(result.authorizationFailures, 1);
  assert.equal(result.transientFailures, 1);
  assert.equal(delays.filter(ms => ms >= 59000 && ms <= 61000).length, 1);
  assert.deepEqual(calls, { '000': 2, '001': 2, '002': 1, '003': 2, '004': 2, '005': 1 });
  assert.ok(signals.every(Boolean));
  assert.doesNotMatch(JSON.stringify(result), /SECRET|auth_token|fixture/);
});

test('a new emergency while waiting for a retry prevents another request', async t => {
  let emergency = false;
  const request = t.mock.method(globalThis, 'fetch', async () => Response.json({ errno: 10005 }));
  await assert.rejects(readStoreDetails('app', 'fixture', [rows[0]], () => {
    if (emergency) throw new Error('active emergency');
  }, async () => { emergency = true; }), /active emergency/);
  assert.equal(request.mock.callCount(), 1);
});

test('persistent throttling preserves confirmed rows and counts unattempted stores as unresolved', async t => {
  const delays: number[] = [];
  const request = t.mock.method(globalThis, 'fetch', async (input: string) => {
    const url = new URL(input);
    if (url.pathname.endsWith('/refresh')) {
      if (Number(url.searchParams.get('app_shop_id')) >= 6) return Response.json({ errno: 10005 });
      return ok({ refresh_token: 'test' });
    }
    if (url.pathname.endsWith('/get')) return ok({ auth_token: 'test' });
    return ok({ brand_id: '10' });
  });
  const result = await readStoreDetails('app', 'test', Array.from({ length: 40 }, (_, i) => mapped(i)),
    undefined, async ms => { delays.push(ms); });
  assert.equal(result.details.length, 6);
  assert.equal(result.failures, 34);
  assert.equal(result.rateLimited, 9);
  assert.equal(request.mock.callCount(), 6 * 3 + 6 + 3);
  assert.deepEqual(delays, [450, 61000]);
});

test('large scans limit simultaneous requests and recheck before each group', async t => {
  let active = 0;
  let checks = 0;
  let peak = 0;
  t.mock.method(globalThis, 'fetch', async (input: string) => {
    active++;
    peak = Math.max(peak, active);
    await Promise.resolve();
    active--;
    const url = new URL(input);
    if (url.pathname.endsWith('/refresh')) return ok({ refresh_token: 'test' });
    if (url.pathname.endsWith('/get')) return ok({ auth_token: 'test' });
    return ok({ brand_id: '10' });
  });
  const scan = await readStoreDetails('app', 'test', Array.from({length: 351}, (_, i) => mapped(i)),
    () => { checks++; }, async () => {});
  assert.equal(scan.details.length, 351);
  assert.equal(peak, 6);
  assert.ok(checks >= 59 && checks < 65);
});

test('a complete empty directory with active local stores does not delete them or confirm freshness', async t => {
  const db = {
    brand: { findUnique: async () => ({ id: 'local', brandId: '123', country: 'MX',
      application: { id: 'app-id', appId: 'app', appSecret: 'stub', country: 'MX' } }) },
    shop: { findMany: async () => [{ ...mapped(1), deletedAt: null }, { ...mapped(2), deletedAt: new Date() }] },
    storeEmergency: { findFirst: async () => null },
    $transaction: async (cb: (tx: unknown) => unknown) => cb({
      $queryRaw: async () => [{ id: 'local' }], storeEmergency: { findFirst: async () => null },
      shop: { findMany: async () => [mapped(1)] },
    }),
  };
  const service = new CatalogSyncService(db as never, { get: () => '' } as never);
  t.mock.method(globalThis, 'fetch', async () => ok({ shops: [], total_cnt: 0 }));
  const result = await service.syncBrandStores('local');
  assert.equal(result.totalShops, 0);
  assert.equal(result.missingLocal, 1);
  assert.equal(result.created + result.updated, 0);
});

test('a missing or inconsistent store identity is never assigned to the requested brand', () => {
  const row = mapped(1);
  assert.equal(verifiedShopBrand(row, { ...row, brandId: '123' }), '123');
  assert.equal(verifiedShopBrand(row, { ...row, brandId: '123', brand_id: '321' }), null);
  assert.equal(verifiedShopBrand(row, { ...row, shopId: '2000', brand_id: '123' }), null);
  assert.equal(verifiedShopBrand(row, { ...row, appShopId: '2', brand_id: '123' }), null);
  assert.equal(verifiedShopBrand(row, { ...row }), null);
});

const local = (i: number) => ({
  ...mapped(i), deletedAt: null, name: 'Store', address: 'Ave', city: 'City',
  latitude: '19.000000', longitude: null,
});
test('unchanged stores and omitted fields avoid writes, including equivalent six-place coordinates', () => {
  const shops = [local(1), local(2), local(3), local(4)];
  const plan = planStoreUpdates([{ ...local(1), name: null, latitude: inventoryCoordinate(19, 90) },
    { ...local(2), name: 'Different' }, local(4)], shops);
  assert.equal(plan.unchanged, 2);
  assert.deepEqual(plan.batches.map(batch => batch.map(row => row.shopId)), [['1002']]);
  assert.equal(inventoryCoordinate(100, 90), null);
  assert.equal(inventoryCoordinate('abc', 180), null);
  assert.equal(inventoryCoordinate(0, 90), '0.000000');
});
test('a shop code cycle spanning 125 stores is never split across transactions', () => {
  const before = Array.from({ length: 125 }, (_, i) => local(i));
  const next = before.map((row, i) => ({ ...row, appShopId: before[(i + 1) % before.length].appShopId }));
  const plan = planStoreUpdates([...next, local(200)], before);
  assert.deepEqual(plan.batches.map(batch => batch.length), [125, 1]);
  assert.equal(plan.unchanged, 0);
});

async function runJob(results: Array<Record<string, unknown> | Error>) {
  const saves: Array<Record<string, any>> = [];
  const sessions = new Set();
  const db = {
    autoFetchExecution: {
      updateMany: async ({ data }: {data: Record<string, unknown>}) => { saves.push(data); return { count: 1 }; },
      update: async () => ({}),
      findUnique: async () => ({ status: 'running', cancelledBrandIds: [], requestedBrandIds: [],
        pool: { brandSettings: [], country: 'MX', kind: 'stores' } }),
    },
    brand: { findMany: async () => results.map((_, i) => ({ id: String(i), brandName: 'B' + i })) },
  };
  const catalog = {
    syncBrandStores: async (id: string, _check: unknown, session: unknown) => {
      sessions.add(session);
      const row = results[Number(id)];
      if (row instanceof Error) throw row;
      return { totalShops: 1, detailFailures: 0, missingLocal: 0, ...row };
    },
  };
  const worker = new AutoFetchProcessor(db as never, catalog as never);
  await worker.process({data: {executionId: 'fake'}} as never);
  assert.equal(sessions.size, results.length ? 1 : 0);
  return { saves, final: saves[saves.length - 1] };
}
test('only fully confirmed brands count as complete, and progress survives the next brand', async () => {
  const {final, saves} = await runJob([{ missingLocal: 5 }, { detailFailures: 10, authorizationFailures: 2 },
    { rateLimited: 3, recovered: 3 }]);
  assert.equal(final.status, 'partial_success');
  assert.equal(final.brandsSucceeded, 1);
  assert.equal(final.totalShops, 3);
  assert.equal(saves.find(row => row.currentBrand === 'B1')?.logs.brands.length, 1);
  assert.equal(final.logs.brands[1].authorizationFailures, 2);
  assert.equal(final.logs.brands[2].error, undefined);
});
test('no confirmed store when local stores exist requires review, a fully recovered scan succeeds', async () => {
  assert.equal((await runJob([])).final.status, 'failed');
  assert.equal((await runJob([{ totalShops: 0, missingLocal: 8 }])).final.status, 'failed');
  assert.equal((await runJob([{ rateLimited: 8, recovered: 8 }])).final.status, 'done');
});
test('protected brands identified without exposing the upstream error and other brands continue', async () => {
  const { final } = await runJob([new Error('active emergency [sensitive]'), {}]);
  assert.equal(final.status, 'partial_success');
  assert.equal(final.brandsSucceeded, 1);
  assert.match(final.logs.brands[0].error, /active emergency/);
  assert.doesNotMatch(JSON.stringify(final), /sensitive/);
});

test('a successful response with a mismatched store after retry does not count as recovered', async t => {
  let limited = true;
  t.mock.method(globalThis, 'fetch', async (input: string) => {
    const url = new URL(input);
    if (url.pathname.endsWith('/refresh')) return ok({ refresh_token: 'test' });
    if (url.pathname.endsWith('/get')) return ok({ auth_token: 'test' });
    if (limited) { limited = false; return Response.json({ errno: 10005 }); }
    return ok({ brand_id: '10', shop_id: '9876' });
  });
  const result = await readStoreDetails('app', 'test', [mapped(0)], undefined, async () => {});
  assert.equal(result.rateLimited, 1);
  assert.equal(result.recovered, 0);
});

test('no-op downloads revalidate the link, failed directory reads are shared only within their job', async t => {
  const db = {
    brand: { findUnique: async () => ({ id: 'local', brandId: '123', country: 'MX',
      application: { id: 'app-id', appId: 'app', appSecret: 'stub', country: 'MX' } }) },
    shop: { findMany: async () => [] },
    storeEmergency: { findFirst: async () => null },
    $transaction: async (cb: (tx: unknown) => unknown) => cb({ $queryRaw: async () => [] }),
  };
  const service = new CatalogSyncService(db as never, { get: () => '' } as never);
  let fail = true;
  const request = t.mock.method(globalThis, 'fetch', async () => ok({ total: fail ? 1 : 0, shop_list: [] }));
  const job = {};
  await assert.rejects(service.syncBrandStores('local', undefined, job), /incomplete/);
  await assert.rejects(service.syncBrandStores('other', undefined, job), /incomplete/);
  assert.equal(request.mock.callCount(), 1);
  fail = false;
  await assert.rejects(service.syncBrandStores('local', undefined, {}), /link changed/);
  assert.equal(request.mock.callCount(), 2);
});

test('a successful city sample or incomplete initial catalog cannot purge brand-wide items', async t => {
  for (const [n, incomplete, expectedPurges] of [[3, false, 0], [2, true, 0], [2, false, 1]] as const) {
    const shops = Array.from({length: n}, (_, i) => ({...mapped(i), id: String(i), city: 'MX'}));
    let purges = 0;
    const db = {
      brand: { findUnique: async () => ({ id: 'local', brandName: 'Brand', shops }) },
      brandItem: { deleteMany: async () => { purges++; } },
    };
    const service = new CatalogSyncService(db as never, {get: () => ''} as never);
    t.mock.method(service, 'syncShopMenu', async () => ({ itemCount: 10 }));
    const result = await service.syncBrandMenus('local', undefined, undefined, incomplete);
    assert.equal(result.shopsSucceeded, 2);
    assert.equal(purges, expectedPurges);
  }
});
