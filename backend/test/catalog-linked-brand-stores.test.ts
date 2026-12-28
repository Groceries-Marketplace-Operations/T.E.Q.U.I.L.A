import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { CatalogSyncService } from '../src/catalog/catalog-sync.service';

const brandId = '10000000-0000-4000-9000-000000000001';
const applicationId = '20000000-0000-4000-9000-000000000002';
const externalId = '5764608000000000001';
const shopId = '5764608000000000002';
const nextId = '5764608000000000003';
const mirrorSecret = 'LOCAL_ONLY_NO_PRODUCTION_SECRET';

function fixture(local = true) {
  const app = { id: applicationId, country: 'MX', appId: '90001', appSecret: local ? mirrorSecret : 'fixture', deletedAt: null as null | Date };
  const brand = { id: brandId, brandId: externalId, country: 'MX', application: app, deletedAt: null as null | Date };
  const inventory = [{ shopId, appShopId: '001', shopName: 'Central', brandExternalId: externalId, city: 'Test', address: null }];
  const flags = { linked: true, emergency: false, emergencyAtCommit: false, locked: false };
  const stores: { shopId: string; appShopId: string; brandId: string; deletedAt?: Date; name?: string; status: string }[] = [];
  const tx = {
    $queryRaw: async (sql: TemplateStringsArray, ...args: string[]) => {
      assert.deepEqual(args, [brandId, applicationId, externalId, app.appId]);
      assert.match(sql.join(''), /FOR NO KEY UPDATE OF b FOR SHARE OF a/);
      flags.locked = true;
      return flags.linked ? [{ id: brandId }] : [];
    },
    storeEmergency: { findFirst: async () => flags.emergencyAtCommit ? { id: 'new-emergency' } : null },
    shop: {
      createMany: async ({ data, skipDuplicates }: { data: typeof stores; skipDuplicates: boolean }) => {
        assert.ok(flags.locked && skipDuplicates);
        const before = stores.length;
        for (const row of data) {
          if (stores.some(s => s.shopId === row.shopId || (s.brandId === row.brandId && s.appShopId === row.appShopId))) continue;
          stores.push(row);
        }
        return { count: stores.length - before };
      },
      findMany: async ({ where }: { where: { brandId: string; deletedAt: null; shopId: { in: string[] } } }) => {
        assert.equal(where.brandId, brandId);
        assert.equal(where.deletedAt, null);
        return stores.filter(s => s.brandId === brandId && !s.deletedAt && where.shopId.in.includes(s.shopId));
      },
      count: async ({ where }: { where: unknown }) => {
        assert.deepEqual(where, { brandId, deletedAt: null, brand: { applicationId, deletedAt: null } });
        return stores.filter(s => s.brandId === brandId && !s.deletedAt).length;
      },
    },
    $executeRaw: async (sql: TemplateStringsArray, json: string, id: string) => {
      assert.equal(id, brandId);
      assert.match(sql.join(''), /s.deleted_at IS NULL/);
      assert.match(sql.join(''), /s.shop_id = r."shopId" AND s.app_shop_id = r."appShopId"/);
      let updated = 0;
      for (const row of JSON.parse(json)) {
        const old = stores.find(s => s.brandId === id && !s.deletedAt && s.shopId === row.shopId && s.appShopId === row.appShopId);
        if (old && row.name && row.name !== old.name) {
          old.name = row.name;
          updated++;
        }
      }
      return updated;
    },
  };
  const db = {
    brand: { findUnique: async () => brand },
    storeEmergency: { findFirst: async () => flags.emergency ? { id: 'emergency' } : null },
    applicationShopInventoryShop: { findMany: async ({ where }: { where: unknown }) => {
      assert.deepEqual(where, { inventory: { applicationId }, brandExternalId: externalId });
      return inventory;
    } },
    $transaction: (task: (db: typeof tx) => unknown) => task(tx),
  };
  const config = { get: (name: string) => name === 'NODE_ENV' ? (local ? 'development' : 'production') : '' };
  const service = new CatalogSyncService(db as never, config as never);
  return { service, brand, app, inventory, flags, stores, run: () => service.fetchLinkedBrandStores(brandId, applicationId) };
}

test('the mirror reads only the matching local inventory, keeps IDs exact and is idempotent', async t => {
  const net = t.mock.method(globalThis, 'fetch', async () => { throw new Error('Unexpected network request'); });
  const h = fixture();
  assert.deepEqual(await h.run(), { source: 'local', totalShops: 1, created: 1, updated: 0, skipped: 0, detailFailures: 0 });
  assert.equal(h.stores[0].shopId, shopId);
  assert.equal(h.stores[0].appShopId, '001');
  assert.equal(h.stores[0].status, 'integrated');
  h.stores[0].status = 'online';
  h.inventory[0].shopName = 'New name';
  assert.equal((await h.run()).updated, 1);
  assert.equal(h.stores[0].status, 'online');
  assert.equal((await h.run()).updated, 0);
  assert.equal(net.mock.callCount(), 0);
});

test('empty inventory falls back only to non-deleted stores of the linked brand', async t => {
  const net = t.mock.method(globalThis, 'fetch', async () => { throw new Error('Unexpected network request'); });
  const h = fixture();
  h.inventory.length = 0;
  assert.deepEqual(await h.run(), { source: 'local', totalShops: 0, created: 0, updated: 0, skipped: 0, detailFailures: 0, inventoryMissing: true });
  h.stores.push({ shopId, appShopId: '1', brandId, status: 'online' });
  h.stores.push({ shopId: nextId, appShopId: '2', brandId: 'foreign', status: 'online' });
  assert.deepEqual(await h.run(), { source: 'local', totalShops: 1, created: 0, updated: 0, skipped: 0, detailFailures: 0, inventoryMissing: true });
  assert.equal(net.mock.callCount(), 0);
});

test('all ambiguous mappings in inventory are skipped, including the first occurrence', async () => {
  const h = fixture();
  h.inventory.push({ ...h.inventory[0], shopId: nextId });
  assert.deepEqual(await h.run(), { source: 'local', totalShops: 0, created: 0, updated: 0, skipped: 2, detailFailures: 0 });
  assert.equal(h.stores.length, 0);
});

test('stale link, deletion, cross-country, emergency and unsafe credentials stop before publication', async t => {
  const net = t.mock.method(globalThis, 'fetch', async () => { throw new Error('Unexpected network request'); });
  const h = fixture();
  h.app.appSecret = 'not-sanitized';
  await assert.rejects(h.run(), /credentials/);
  h.app.appSecret = mirrorSecret;
  await assert.rejects(h.service.fetchLinkedBrandStores(brandId, 'replaced'), /no longer linked/);
  h.brand.deletedAt = new Date();
  await assert.rejects(h.run(), /not found/);
  h.brand.deletedAt = null;
  h.app.deletedAt = new Date();
  await assert.rejects(h.run(), /no longer linked/);
  h.app.deletedAt = null;
  h.app.country = 'CO';
  await assert.rejects(h.run(), /country/);
  h.app.country = 'MX';
  h.flags.emergency = true;
  await assert.rejects(h.run(), /active emergency/);
  h.flags.emergency = false;
  h.flags.emergencyAtCommit = true;
  await assert.rejects(h.run(), /active emergency/);
  h.flags.emergencyAtCommit = false;
  h.flags.linked = false;
  await assert.rejects(h.run(), /link changed/);
  assert.equal(h.stores.length, 0);
  assert.equal(net.mock.callCount(), 0);
});

test('shop_id and app_shop_id collisions cannot move, resurrect or rename unrelated shops', async () => {
  for (const old of [
    { shopId, appShopId: '001', brandId: 'foreign', status: 'online' },
    { shopId, appShopId: '001', brandId, status: 'online', deletedAt: new Date() },
    { shopId, appShopId: 'ABC', brandId, status: 'online' },
    { shopId: nextId, appShopId: '001', brandId, status: 'online' },
  ]) {
    const h = fixture();
    h.stores.push({ ...old });
    assert.deepEqual(await h.run(), { source: 'local', totalShops: 0, created: 0, updated: 0, skipped: 1, detailFailures: 0 });
    assert.deepEqual(h.stores, [old]);
  }
});

test('fresh shop discovery skips secondary brands, missing brand and ambiguous store codes without fetching menus', async t => {
  const h = fixture(false);
  const paths: string[] = [];
  t.mock.method(globalThis, 'fetch', async (input: string | URL) => {
    const url = new URL(input);
    paths.push(url.pathname);
    const code = url.searchParams.get('app_shop_id');
    switch (url.pathname) {
      case '/v1/shop/shop/list':
        return new Response('{"errno":0,"data":{"total":7,"shop_list":[' +
          '{"shop_id":' + shopId + ',"app_shop_id":"001"},{"shop_id":' + nextId + ',"app_shop_id":"002"},' +
          '{"shop_id":"6","app_shop_id":"006"},{"shop_id":"7","app_shop_id":"007"},' +
          '{"shop_id":"3","app_shop_id":"003"},{"shop_id":"4","app_shop_id":"004"},{"shop_id":"5","app_shop_id":"004"}]}}');
      case '/v1/auth/authtoken/refresh': return Response.json({ errno: 0, data: { refresh_token: code } });
      case '/v1/auth/authtoken/get': return Response.json({ errno: 0, data: { auth_token: code } });
      case '/v1/shop/shop/detail': {
        const token = url.searchParams.get('auth_token');
        if (token === '006') return Response.json({ errno: 0, data: { brand_id: externalId, shop_id: '19' } });
        if (token === '007') return Response.json({ errno: 0, data: { brand_id: externalId, app_shop_id: '008' } });
        const id = token === '001' ? externalId : token === '002' ? '5764608000000000000' : 'null';
        return new Response('{"errno":0,"data":{"brand_id":' + id + ',"name":"Test"}}');
      }
      default: throw new Error('Unexpected URL');
    }
  });
  assert.deepEqual(await h.run(), {
    source: 'didi', totalShops: 1, created: 1, updated: 0, skipped: 1, detailFailures: 5,
    unverified: 5, otherBrands: 1, conflicts: 0, recovered: 0, rateLimited: 0,
    missingLocal: 0, authorizationFailures: 0,
  });
  assert.equal((await h.run()).created, 0);
  assert.equal(paths.filter(p => p === '/v1/shop/shop/list').length, 2);
  assert.equal(paths.filter(p => p === '/v1/shop/shop/detail').length, 10);
  assert.equal(paths.length, 32);
  assert.equal(h.stores[0].shopId, shopId);
});
