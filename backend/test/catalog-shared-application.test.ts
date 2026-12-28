import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { CatalogSyncService } from '../src/catalog/catalog-sync.service';
import { AutoTurnOffShopProcessor } from '../src/integrations/auto-turn-off-shop.processor';
import { HandlerProcessor } from '../src/queue/handler.processor';

const app = { id: 'shared', appId: 'app', appSecret: 'fixture' };
const brand = { id: 'local-a', brandId: '5764608000000000001', application: app };
const other = { id: 'local-b', brandId: '5764608000000000002', application: app };
const shop = { shopId: '5764608000000000012', appShopId: '0012' };

test('automatic fetch shares the directory but only syncs each confirmed destination and never deletes on source scan', async t => {
  const writes: string[][] = [];
  const tx = {
    $executeRaw: async () => 1,
    $queryRaw: async () => [{ id: brand.id }],
    storeEmergency: { findFirst: async () => null },
    shop: {
      findMany: async ({ where }: { where: { brandId?: string } }) =>
        where.brandId ? [{ shopId: where.brandId === brand.id ? '1' : '2', appShopId: where.brandId === brand.id ? '000' : '001' }] : [],
      upsert: async ({ create }: { create: typeof shop & { brandId: string } }) => {
        writes.push([create.shopId, create.brandId]);
      },
    },
  };
  const db = {
    brand: { findUnique: async ({ where }: { where: { id: string } }) => where.id === brand.id ? brand : other },
    shop: { findMany: async () => [] },
    storeEmergency: tx.storeEmergency,
    $transaction: async (fn: (client: typeof tx) => Promise<number>) => fn(tx),
  };
  const catalog = new CatalogSyncService(db as never, { get: () => '' } as never);
  const details = [
    { brand_id: brand.brandId }, { brand_id: other.brandId }, { brand_id: 0 }, {},
    { brand_id: brand.brandId, shop_id: '29' }, { brand_id: other.brandId, app_shop_id: '999' },
    { brand_id: '5764608000000000003' },
  ];
  let pages = 0;
  t.mock.method(globalThis, 'fetch', async (input: string) => {
    const url = new URL(input);
    const code = url.searchParams.get('app_shop_id');
    switch (url.pathname) {
      case '/v1/shop/shop/list':
        pages++;
        return Response.json({ errno: 0, data: { total: details.length,
          shop_list: details.map((_, i) => ({ shop_id: String(i + 1), app_shop_id: '00' + i })),
        } });
      case '/v1/auth/authtoken/refresh': return Response.json({ errno: 0, data: { refresh_token: code } });
      case '/v1/auth/authtoken/get': return Response.json({ errno: 0, data: { auth_token: code } });
      case '/v1/shop/shop/detail': return Response.json({ errno: 0, data: details[Number(url.searchParams.get('auth_token'))] });
      default: throw new Error('Unexpected API call');
    }
  });
  const session = {};
  for (const target of [brand, other]) {
    const result = await catalog.syncBrandStores(target.id, undefined, session);
    assert.equal(result.totalShops, 1);
    assert.equal(result.detailFailures, 4);
    assert.equal(result.unverified, 4);
    assert.equal(result.otherBrands, 2);
    assert.equal(result.missingLocal, 0);
  }
  assert.deepEqual(writes, [['1', brand.id], ['2', other.id]]);
  assert.equal(pages, 1);
  await catalog.syncBrandStores(brand.id, undefined, {});
  assert.equal(pages, 2, 'a new job must reload even within 30 minutes');
});

test('export persistence rejects unverified shops and a link changed during download', async () => {
  const tx = {
    $executeRaw: async () => 1, $queryRaw: async () => [],
    shop: { findMany: async () => [] },
  };
  const db = {
    task: { findUnique: async () => ({ brand, taskShops: [], formValues: [] }) },
    brandMenuCategory: { findMany: async () => [] },
    $transaction: async (fn: (client: typeof tx) => Promise<unknown>) => fn(tx),
  };
  const processor = new HandlerProcessor(null!, db as never, { get: () => '' } as never, null!, null!, null!);
  const ctx = await processor['buildContext']('step', 'task', [], true, 'export_shop_list');
  await assert.rejects(ctx.syncBrandShops([shop]), /conflicting/);
  await assert.rejects(ctx.syncBrandShops([{ ...shop, brandId: other.brandId }]), /conflicting/);
  await assert.rejects(ctx.syncBrandShops([{ ...shop, brandId: brand.brandId }]), /link changed/);
});

test('resolving a rule through the directory alone cannot assign shops in a shared application', async () => {
  const owners = [brand, other];
  let writes = 0;
  const db = {
    brand: { findMany: async () => owners },
    shop: { upsert: async () => { writes++; } },
    $transaction: (queries: Promise<void>[]) => Promise.all(queries),
  };
  const processor = new AutoTurnOffShopProcessor(db as never, null!, null!, null!, null!);
  await processor['persistResolvedShops'](brand.id, app.id, [shop]);
  assert.equal(writes, 0);
  owners.pop();
  await processor['persistResolvedShops'](brand.id, app.id, [shop]);
  assert.equal(writes, 1);
});
