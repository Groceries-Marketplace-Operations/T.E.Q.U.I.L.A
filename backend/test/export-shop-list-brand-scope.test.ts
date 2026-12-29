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
  return { run, report, syncs, detailsSeen: () => detailsSeen };
}

test('the same store reads export a filterable calendar with local shifts and closures only for the verified brand', async t => {
  const closed = { bizHoliday: '2026-12-25', restAllDay: true, bizTime: [] };
  const { run, detailsSeen } = await fixture(t, [
    ['0012', { brand_id: A, name: 'Tienda Centro', city_name: 'Monterrey',
      biz_day_time: [{ biz_day: [5, 6], biz_time: [{ begin: '08:00', end: '22:00' }] }],
      biz_holiday_time: [
        { biz_holiday: '2026-12-26', rest_all_day: 0,
          biz_time: [{ begin: '11:00', end: '23:59' }, { begin: '00:00', end: '03:00' }] },
        closed, closed,
      ] }],
    ['0022', { brand_id: B, name: 'Other brand', biz_holiday_time: [closed] }],
    ['0023', { brandId: A, name: 'Norte', bizHolidayTime: [
      { bizHoliday: '2027-01-01', restAllDay: false, bizTime: [{ begin: '00:00', end: '24:00' }] },
    ], bizDayTime: [{ bizDay: [5], bizTime: [{ begin: '09:00', end: '18:00' }] }] }],
  ]);
  const result = await run(A) as { fileKey: string; specialHours: unknown };
  assert.equal(detailsSeen(), 3);
  assert.deepEqual(result.specialHours, { dates: 3, closedDates: 1, withDates: 2, empty: 0, unavailable: 0, needsReview: 0 });
  const book = new Workbook();
  await book.xlsx.readFile(join('uploads', 'exports', result.fileKey));
  assert.deepEqual(book.worksheets.map(s => s.name), ['Tiendas', 'Días especiales']);
  const [weekly, special] = book.worksheets;
  assert.equal(weekly.columnCount, 17);
  assert.equal(weekly.getCell('O2').value, '08:00-22:00');
  assert.equal(weekly.getCell('B2').value, '0012');
  assert.equal(special.views[0].state, 'frozen');
  assert.equal(special.autoFilter, 'A2:H5');
  assert.equal(special.rowCount, 5);
  assert.equal(special.getCell('A3').value, 'Tienda Centro');
  assert.deepEqual(special.getCell('B3').value, new Date('2026-12-25T00:00:00Z'));
  assert.equal(special.getCell('C3').value, 'Cerrada todo el día');
  assert.equal(special.getCell('D3').text, '');
  assert.deepEqual(special.getCell('B4').value, new Date('2026-12-26T00:00:00Z'));
  assert.equal(special.getCell('D4').value, '00:00–03:00 / 11:00–23:59');
  assert.equal(special.getCell('E4').value, '08:00-22:00');
  assert.equal(special.getCell('G4').value, '0012');
  assert.equal(special.getCell('H4').value, shopId(0));
  assert.equal(special.getCell('H4').numFmt, '@');
  assert.equal(special.getCell('D5').value, '00:00–24:00');
  assert.equal(special.getCell('E5').value, '09:00-18:00');
  assert.equal(special.getCell('H5').value, shopId(2));
});

test('missing, empty and invalid calendars remain distinct without losing valid dates or affecting inventory status', async t => {
  const { run, detailsSeen } = await fixture(t, [
    ['001', { brand_id: A, biz_holiday_time: [] }],
    ['002', { brand_id: A }],
    ['003', { brand_id: A, biz_holiday_time: [
      { biz_holiday: '2026-12-23', rest_all_day: 1 },
      { biz_holiday: '2026-12-24', rest_all_day: 1 },
      { bizHoliday: '2026-12-24', restAllDay: false, bizTime: [{ begin: '08:00', end: '20:00' }] },
      { bizHoliday: '2026-12-25', restAllDay: false, bizTime: [] },
      { bizHoliday: '2026-02-31', restAllDay: true }, null,
    ] }],
    ['004', { brand_id: A, biz_holiday_time: 'malformed' }],
  ]);
  const result = await run(A) as { fileKey: string; specialHours: unknown; partial: boolean };
  assert.equal(detailsSeen(), 4);
  assert.equal(result.partial, false);
  assert.deepEqual(result.specialHours, { dates: 1, closedDates: 1, withDates: 1, empty: 1, unavailable: 1, needsReview: 2 });
  const book = new Workbook();
  await book.xlsx.readFile(join('uploads', 'exports', result.fileKey));
  const sheet = book.getWorksheet('Días especiales')!;
  assert.equal(sheet.getCell('C3').value, 'Sin fechas especiales');
  assert.equal(sheet.getCell('C4').value, 'Sin datos de DiDi');
  assert.equal(sheet.getCell('C5').value, 'Cerrada todo el día');
  assert.deepEqual(sheet.getCell('B6').value, new Date('2026-12-24T00:00:00Z'));
  for (const i of [6, 7, 8, 9]) assert.equal(sheet.getCell('C' + i).value, 'Revisar calendario');
  assert.equal(sheet.getCell('B8').value, null);
  assert.equal(sheet.rowCount, 9);
});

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
