import { strict as assert } from 'node:assert';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, TestContext } from 'node:test';
import { Workbook } from 'exceljs';
import { BrandShopSyncInput, HandlerContext } from '../src/queue/handler.processor';
import { exportShopList } from '../src/queue/handlers/export-shop-list.handler';

// Adjacent DiDi IDs would collide if converted to JavaScript numbers.
const A = '5764608000000000001';
const B = '5764608000000000002';
const C = '5764608000000000003';
const shopId = (n: number) => '576461000000000000' + n;

type Store = [code: string, detail: Record<string, unknown> | null];

async function fixture(t: TestContext, stores: Store[]) {
  const cwd = process.cwd();
  const dir = await mkdtemp(join(tmpdir(), 'brand-store-export-'));
  const originalFetch = global.fetch;
  t.after(async () => {
    global.fetch = originalFetch;
    process.chdir(cwd);
    await rm(dir, { recursive: true, force: true });
  });
  process.chdir(dir);

  const directory = stores.map(([code], i) => ({ shop_id: shopId(i), app_shop_id: code }));
  const syncs: { shops: BrandShopSyncInput[]; detailsSeen: number }[] = [];
  let detailsSeen = 0;
  const reply = (data: unknown) => new Response(
    JSON.stringify({ errno: 0, data }).replace(/"(\d{19})"/g, '$1'),
  );
  global.fetch = async input => {
    const { pathname, searchParams } = new URL(String(input));
    const code = searchParams.get('app_shop_id');
    switch (pathname) {
      case '/v1/shop/shop/list':
        return reply({ total: directory.length, shop_list: directory });
      case '/v1/auth/authtoken/refresh':
        return reply({ refresh_token: code });
      case '/v1/auth/authtoken/get':
        return reply({ auth_token: code });
      case '/v1/shop/shop/detail': {
        detailsSeen++;
        const i = stores.findIndex(([value]) => value === searchParams.get('auth_token'));
        const detail = stores[i][1];
        if (!detail) return new Response(JSON.stringify({ errno: 10101 }));
        return reply({ ...directory[i], ...detail });
      }
      default: throw new Error('Unexpected request: ' + pathname);
    }
  };

  function run(brandId: string) {
    const ctx: Pick<HandlerContext, 'brand' | 'addNote' | 'syncBrandShops'> = {
      brand: {
        id: 'local-' + brandId, brandId, brandName: 'Test ' + brandId,
        country: 'MX', kaType: null, category: null,
        application: { id: 'shared', appId: 'sample', appName: 'Shared', appSecret: 'fixture' },
      },
      addNote: () => {},
      syncBrandShops: async (shops: BrandShopSyncInput[]) => {
        syncs.push({ shops, detailsSeen });
        return { total: shops.length, created: shops.length, updated: 0 };
      },
    };
    return exportShopList(ctx as HandlerContext);
  }

  async function report(brandId: string) {
    const result = await run(brandId) as { fileKey: string; totalShops: number; storedShops: number };
    const workbook = new Workbook();
    await workbook.xlsx.readFile(join(dir, 'uploads', 'exports', result.fileKey));
    const sheet = workbook.getWorksheet('Tiendas')!;
    const pairs = Array.from({ length: sheet.rowCount - 1 }, (_, i) => [
      sheet.getCell(i + 2, 1).value, sheet.getCell(i + 2, 2).value,
    ]);
    assert.equal(result.totalShops, pairs.length);
    assert.equal(result.storedShops, pairs.length);
    return pairs;
  }
  return { run, report, syncs };
}

test('store export waits for details and scopes both the catalog and XLSX to each brand in a shared app', async t => {
  const { report, syncs } = await fixture(t, [
    ['0001', { brand_id: A }], ['0002', { brand_id: B }], ['0003', { brand_id: C }],
    ['0004', {}], ['0005', { brand_id: 0 }], ['0006', null],
    ['0007', { brand_id: A, shop_id: shopId(8) }],
    ['0008', { brand_id: A, app_shop_id: 'other' }],
  ]);
  for (const [i, brandId] of [A, B, C].entries()) {
    const expected = [[shopId(i), '000' + (i + 1)]];
    assert.deepEqual(await report(brandId), expected);
    assert.equal(syncs.length, i + 1);
    assert.equal(syncs[i].detailsSeen, (i + 1) * 8);
    assert.deepEqual(syncs[i].shops.map(s => [s.shopId, s.appShopId]), expected);
    assert.equal(syncs[i].shops[0].brandId, brandId);
  }
});

test('a brand with no matching stores exports only headings without syncing other brands', async t => {
  const { report, syncs } = await fixture(t, [['0001', { brand_id: B }], ['0002', { brand_id: C }]]);
  assert.deepEqual(await report(A), []);
  assert.deepEqual(syncs, []);
});

test('unverified store details never fall back to the brand selected in the task', async t => {
  const { run, syncs } = await fixture(t, [['0001', null], ['0002', {}], ['0003', { brand_id: '0' }]]);
  await assert.rejects(run(A));
  assert.deepEqual(syncs, []);
});

test('a duplicated app_shop_id excludes both ambiguous stores while preserving a valid store', async t => {
  const { report, syncs } = await fixture(t, [
    ['0001', { brand_id: A }], ['0001', { brand_id: A }], ['0003', { brand_id: A }],
  ]);
  assert.deepEqual(await report(A), [[shopId(2), '0003']]);
  assert.deepEqual(syncs.map(call => call.shops.map(s => s.shopId)), [[shopId(2)]]);
});
