import { strict as assert } from 'node:assert';
import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { HandlerProcessor, type BrandShopSyncInput, type HandlerContext } from '../src/queue/handler.processor';
import { exportShopList } from '../src/queue/handlers/export-shop-list.handler';

const brand = {
  id: 'local', brandId: '5764608000000000001', brandName: 'Example', country: 'MX',
  category: null, kaType: null,
  application: { id: 'shared', appId: 'app', appName: 'App', appSecret: 'fake' },
};
const pair = { shopId: '5764608000000000002', appShopId: '0002' };
const mapping = { shop_id: pair.shopId, app_shop_id: pair.appShopId };

function exportFixture(t: TestContext, entries = [mapping], total = entries.length) {
  const notes: string[] = [];
  const writes: BrandShopSyncInput[][] = [];
  const requests: string[] = [];
  const cwd = process.cwd();
  const dir = mkdtempSync(join(tmpdir(), 'export-inventory-'));
  process.chdir(dir);
  t.after(() => {
    process.chdir(cwd);
    rmSync(dir, { recursive: true, force: true });
  });
  t.mock.method(globalThis, 'setTimeout', (fn: () => void) => { queueMicrotask(fn); return 1; });
  t.mock.method(globalThis, 'fetch', async (input: string) => {
    const { pathname, searchParams } = new URL(input);
    const code = searchParams.get('app_shop_id');
    const reply = (data: unknown) => Response.json({ errno: 0, data });
    switch (pathname) {
      case '/v1/shop/shop/list': return reply({ shops: entries, total_cnt: total });
      case '/v1/auth/authtoken/refresh': return reply({ refresh_token: code });
      case '/v1/auth/authtoken/get': return reply({ auth_token: code });
      case '/v1/shop/shop/detail': {
        const target = searchParams.get('auth_token')!;
        requests.push(target);
        if (target === 'denied') return Response.json({ errno: 10101, errmsg: 'sensitive detail' });
        if (target === 'other') return reply({ brand_id: '5764608000000000003' });
        if (target === 'unknown') return reply({});
        if (target === 'retry' && requests.filter(c => c === target).length === 1) {
          return Response.json({ errno: '10005', errmsg: 'sensitive throttle' });
        }
        return reply({ brand_id: brand.brandId, name: ' Shop ', city_name: ' ', city: 'City',
          addr: 'Address', lat: 0, lng: 'invalid', biz_day_time: [null] });
      }
      default: throw new Error('Unexpected request');
    }
  });
  const ctx: Pick<HandlerContext, 'brand' | 'addNote' | 'syncBrandShops'> = {
    brand,
    addNote: (line: string) => { notes.push(line); },
    syncBrandShops: async (shops: BrandShopSyncInput[]) => {
      writes.push(shops);
      return { total: shops.length, created: 0, updated: shops.length };
    },
  };
  return { ctx: ctx as HandlerContext, notes, writes, requests,
    files: () => readdirSync(dir, { recursive: true }).filter(file => file.toString().endsWith('.xlsx')).length };
}

test('export validates the entire directory before reading any detail or writing a file', async t => {
  const fixture = exportFixture(t, [mapping], 2);
  await assert.rejects(exportShopList(fixture.ctx), /incomplete/);
  assert.deepEqual(fixture.requests, []);
  assert.deepEqual(fixture.writes, []);
  assert.equal(fixture.files(), 0);
});

test('export scopes shared apps, reports ambiguous, unknown and denied records and preserves a usable workbook', async t => {
  const fixture = exportFixture(t, ['denied', 'other', 'unknown', 'same', 'same', 'retry']
    .map((app_shop_id, i) => ({ shop_id: String(i + 1), app_shop_id })));
  const result = await exportShopList(fixture.ctx) as Record<string, unknown>;
  assert.equal(result.partial, true);
  assert.equal(result.syncFailed, false);
  assert.equal(result.totalShops, 1);
  assert.equal(result.unverified, 4);
  assert.equal(result.ambiguous, 2);
  assert.equal(result.invalidBrand, 1);
  assert.equal(result.otherBrands, 1);
  assert.equal(result.authorizationFailures, 1);
  assert.equal(result.recovered, 1);
  assert.equal(result.rateLimited, 1);
  assert.equal(fixture.files(), 1);
  assert.equal(fixture.requests.includes('same'), false);
  assert.deepEqual(fixture.writes, [[{
    shopId: '6', appShopId: 'retry', brandId: brand.brandId, name: 'Shop', address: 'Address',
    city: 'City', latitude: 0, longitude: undefined,
  }]]);
  assert.match(fixture.notes.join('\n'), /Resultado parcial/);
  assert.doesNotMatch(JSON.stringify([fixture.notes, result]), /sensitive/);
});

test('a recovered throttle alone is a complete download', async t => {
  const fixture = exportFixture(t, [{ ...mapping, app_shop_id: 'retry' }]);
  const result = await exportShopList(fixture.ctx) as Record<string, unknown>;
  assert.equal(result.recovered, 1);
  assert.equal(result.partial, false);
  assert.equal(result.storedShops, 1);
  assert.equal(fixture.files(), 1);
});

test('local sync errors produce a partial report without disclosing the database message', async t => {
  const fixture = exportFixture(t);
  fixture.ctx.syncBrandShops = async () => { throw new Error('sensitive database text'); };
  const result = await exportShopList(fixture.ctx) as Record<string, unknown>;
  assert.equal(result.partial, true);
  assert.equal(result.syncFailed, true);
  assert.equal(result.storedShops, 0);
  assert.equal(result.unverified, 0);
  assert.equal(fixture.files(), 1);
  assert.match(fixture.notes.join('\n'), /inventario local/);
  assert.doesNotMatch(JSON.stringify([fixture.notes, result]), /sensitive/);
});

async function persist(handler: string, previousBrand: string, fields: Partial<BrandShopSyncInput>) {
  type Write = { create: Record<string, unknown>; update: Record<string, unknown> };
  const writes: Write[] = [];
  const tx = {
    $executeRaw: async () => 1,
    $queryRaw: async () => [{ id: brand.id }],
    shop: {
      findMany: async () => [{ id: 'shop', ...pair, brandId: previousBrand }],
      update: async () => ({}),
      upsert: async (data: Write) => { writes.push(data); return { id: 'shop' }; },
    },
  };
  const db = {
    task: { findUnique: async () => ({ brand, taskShops: [], formValues: [] }) },
    brandMenuCategory: { findMany: async () => [] },
    $transaction: async (fn: (client: typeof tx) => Promise<unknown>) => fn(tx),
  };
  const processor = new HandlerProcessor(null!, db as never, { get: () => '' } as never, null!, null!, null!);
  const ctx = await processor['buildContext']('step', 'task', [], true, handler);
  await ctx.syncBrandShops([{ ...pair, ...fields }]);
  assert.equal(writes.length, 1);
  return writes[0];
}

test('export does not downgrade online stores or clear valid metadata and menu on sparse detail', async () => {
  const { create, update } = await persist('export_shop_list', brand.id, {
    brandId: brand.brandId, city: ' ', name: '', latitude: '', address: '',
  });
  assert.equal(create.status, 'integrated');
  assert.deepEqual(update, { appShopId: pair.appShopId, brandId: brand.id, deletedAt: null });
});

test('export resets menu metadata only when store ownership changes', async () => {
  const { update } = await persist('export_shop_list', 'previous', {
    brandId: brand.brandId, address: 'Address', latitude: 0,
  });
  assert.deepEqual(update, {
    appShopId: pair.appShopId, brandId: brand.id, deletedAt: null, address: 'Address', latitude: '0',
    menuSyncStatus: 'never', menuSyncedAt: null, menuSyncError: null, menuItemCount: 0,
  });
});

test('manual integration keeps its original status and empty field semantics', async () => {
  const { update } = await persist('add_shops_to_integration', 'previous', { name: '', driverCashBlocked: false });
  assert.deepEqual(update, {
    appShopId: pair.appShopId, brandId: brand.id, deletedAt: null, name: null, driverCashBlocked: false,
    status: 'integrated',
  });
});
