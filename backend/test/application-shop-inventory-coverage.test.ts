import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { ApplicationShopInventoryService } from '../src/application-shop-inventory/application-shop-inventory.service';
import { encrypt } from '../src/common/crypto.util';
import * as budget from '../src/shops/didi-read-budget';

const key = '51'.repeat(32);
const app = { id: 'app', appId: '5764600000000000001', appSecret: encrypt('test-secret', key), country: 'MX', deletedAt: null };
const localBrand = { brandId: '20', brandName: 'Catalog' };
const shop = (id: number) => ({ shop_id: id, app_shop_id: '0' + id });
const body = (shops: unknown[], total = shops.length) => JSON.stringify({ errno: '0', data: { shops, total } });
type Row = Record<string, unknown>;

async function fetchSnapshot(
  responses: (string | Response)[],
  options: { previous?: number; changeApp?: boolean; stale?: boolean } = {},
) {
  const saved: Row[] = [];
  const updates: Row[] = [];
  const calls: string[] = [];
  let deleted = false;
  let started: Date;
  const snapshot = () => ({
    id: 'snapshot', activeRunId: 'run', fetchStatus: 'running', application: app,
    totalShops: options.previous ?? 10, fetchStartedAt: started,
  });
  const updateMany = async ({ where, data }: { where: Row; data: Row }) => {
    if (where.updatedAt) return { count: 0 };
    if (data.fetchStartedAt) started = data.fetchStartedAt as Date;
    else assert.equal(where.fetchStartedAt, started);
    updates.push(data);
    return { count: 1 };
  };
  const prisma = {
    applicationShopInventory: { findFirst: snapshot, findUnique: snapshot, updateMany },
    application: { findUnique: () => app },
    brand: { findMany: ({where}: {where: Row}) => {
      assert.deepEqual(where, { applicationId: 'app', country: 'MX', deletedAt: null });
      return [localBrand];
    } },
    shop: { findMany: ({where}: {where: Row}) => {
      assert.deepEqual(where.brand, { applicationId: 'app', country: 'MX', deletedAt: null });
      return [1, 2, 3, 4, 5].map(n => ({
        shopId: String(n), appShopId: n === 5 ? 'other' : '0' + n, name: 'Store', brand: localBrand,
      }));
    } },
    $transaction: async (run: (tx: unknown) => Promise<void>) => run({
      applicationShopInventory: {
        findUnique: () => ({
          ...snapshot(),
          application: options.changeApp ? { ...app, appId: 'different' } : app,
          fetchStartedAt: options.stale ? new Date(1) : started,
        }),
        updateMany,
      },
      applicationShopInventoryShop: {
        deleteMany: () => { deleted = true; },
        createMany: ({data}: {data: Row[]}) => saved.push(...data),
      },
    }),
  };
  const coordinator = { withShopListRateLimit: (id: string, action: () => Promise<unknown>) => {
    calls.push('coordinator:' + id);
    return action();
  } };
  const service = new ApplicationShopInventoryService(prisma as never, {getOrThrow: () => key} as never, coordinator as never);
  const oldFetch = globalThis.fetch;
  const oldRead = budget.storeRead;
  try {
    Object.assign(budget, { storeRead: (id: string, kind: string, action: () => Promise<unknown>) => {
      calls.push(kind + ':' + id);
      return action();
    } });
    globalThis.fetch = async (url, init) => {
      assert.match(String(url), /\/shop\/shop\/list$/);
      assert.ok(init?.signal);
      calls.push('request');
      const response = responses.shift();
      if (!response) throw new Error('unexpected request');
      return typeof response === 'string' ? new Response(response) : response;
    };
    await service.processQueuedFetch();
  } finally {
    globalThis.fetch = oldFetch;
    Object.assign(budget, { storeRead: oldRead });
  }
  return { saved, deleted, calls, final: updates[updates.length - 1], updates };
}

test('rate limits use both queues on every attempt, then preserve large unquoted shop and nested brand IDs', async () => {
  const {saved, calls, final} = await fetchSnapshot([
    new Response('unavailable', { status: 429 }),
    '{"errno":"10005"}',
    '{"errno":0,"data":{"total_cnt":"1","shop_list":[{"shop_id" :5764607688097661019,"app_shop_id":"0001","brand_info":{"id" :5764607529999999999,"name":"New"}}]}}',
  ]);
  assert.equal(final.fetchStatus, 'succeeded');
  assert.equal(final.lastError, null);
  assert.deepEqual(calls, Array(3).fill(['coordinator:app','list:' + app.appId,'request']).flat());
  assert.equal(saved[0].shopId, '5764607688097661019');
  assert.equal(saved[0].appShopId, '0001');
  assert.equal(saved[0].brandExternalId, '5764607529999999999');
});

test('local metadata never attributes a foreign brand or a store with a mismatched code', async () => {
  const {saved, final} = await fetchSnapshot([body([
    {...shop(1), brand_id: '88'},
    {...shop(2), brand_name: 'Only name'},
    {...shop(3), brand_id: '20'},
    shop(4), shop(5),
  ])]);
  assert.equal(final.identifiedBrandShops, 4);
  assert.equal(final.totalBrands, 3);
  assert.deepEqual(saved.map(row => [row.brandExternalId, row.brandName, row.brandSource]), [
    ['88', null, 'remote'], [null, 'Only name', 'remote'], ['20', 'Catalog', 'remote_id_local_name'],
    ['20', 'Catalog', 'local'], [null, null, null],
  ]);
  assert.equal(saved[4].shopName, null);
});

test('code collisions across pages omit both sides, explain partial coverage and keep unrelated stores', async () => {
  const {saved, final, updates} = await fetchSnapshot([
    body(Array.from({length: 100}, (_, i) => shop(i + 1)), 101),
    body([{...shop(101), app_shop_id: '01'}], 101),
  ]);
  assert.equal(final.fetchStatus, 'succeeded');
  assert.equal(final.totalShops, 99);
  assert.match(String(final.lastError), /2 tiendas/);
  assert.equal(updates[updates.length - 2].fetchShopsDiscovered, 101);
  assert.equal(saved.some(row => row.appShopId === '01'), false);
});

test('incomplete or ambiguous directories and scope/lease changes preserve the previous snapshot', async () => {
  for (const result of [
    await fetchSnapshot([body([])]),
    await fetchSnapshot([body([shop(1)], 2)]),
    await fetchSnapshot([body([shop(1), {...shop(2), app_shop_id: '01'}])]),
    await fetchSnapshot([body([shop(1), shop(1)])]),
    await fetchSnapshot([body([{...shop(1), brand_id: 3, brand: {id: 4}}])]),
    await fetchSnapshot([body([shop(1)])], { changeApp: true }),
    await fetchSnapshot([body([shop(1)])], { stale: true }),
    await fetchSnapshot(Array(3).fill('{"errno":10005,"errmsg":"do not leak"}')),
    await fetchSnapshot(['invalid JSON do not leak']),
  ]) {
    assert.equal(result.final.fetchStatus, 'failed');
    assert.doesNotMatch(String(result.final.lastError), /do not leak/);
    assert.equal(result.deleted, false);
  }
  assert.equal((await fetchSnapshot([body([])], {previous: 0})).final.fetchStatus, 'succeeded');
});

test('a brand inferred locally and a DiDi brand share the same group but keep explicit mixed provenance', async () => {
  const filters: Row[] = [];
  const prisma = {
    applicationShopInventory: {findUnique: () => ({totalShops: 3})},
    applicationShopInventoryShop: {
      findMany: () => [
        {brandExternalId: '20', brandName: 'Old', brandSource: 'local'},
        {brandExternalId: '20', brandName: 'New', brandSource: 'remote'},
        {brandExternalId: null, brandName: 'New', brandSource: 'remote'},
      ],
      count: ({where}: {where: Row}) => filters.push(where),
    },
  };
  const service = new ApplicationShopInventoryService(prisma as never, {getOrThrow: () => key} as never, {} as never);
  const groups = await service.brands('id');
  assert.equal(groups.data.length, 2);
  assert.deepEqual(groups.data[0], {brandExternalId: '20', brandName: 'New', brandSource: 'mixed', shopCount: 2});
  await service.shops('id', { page: 1, limit: 50, brand: 'name:New' });
  assert.deepEqual(filters[0].AND, [{brandExternalId: null, brandName: {equals: 'New', mode: 'insensitive'}}]);
});
