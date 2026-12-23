import 'reflect-metadata';
import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { StoreMonitorQuery, StoreMonitorService } from '../src/integrations/store-monitor.service';
import { storeEmergencyLiveWhere } from '../src/integrations/store-emergency-status';
import { activeCrClosureWhere } from '../src/integrations/store-cr.util';

const hour = 3_600_000;

function shop(n: number, overrides: {
  brandKey?: string; brandId?: string; brandName?: string; country?: string; name?: string | null;
  city?: string | null; live?: boolean; outcome?: string | null; reason?: string | null;
  code?: string; age?: number | null;
} = {}) {
  const { age = 0, ...fields } = overrides;
  return {
    id: 'uuid-' + n, shopId: String(9000000000000000000n + BigInt(n)), appShopId: String(n).padStart(5, '0'),
    brandKey: 'brand-a', brandId: '101', brandName: 'Marca Ámbar', country: 'MX', city: 'Mérida',
    name: 'Tienda ' + n, live: true, poolName: 'Grupo de prueba', outcome: 'opened', reason: 'biz_open',
    code: null, age, ...fields,
  };
}

function monitor(rows: ReturnType<typeof shop>[], options: {
  emergencies?: { brandId: string; mode: string; targets: { shopId: string }[] }[];
  cr?: string[];
  failFirst?: boolean;
} = {}) {
  const calls = { reads: 0, emergencies: 0, cr: 0 };
  let asOf: Date;
  const prisma = {
    async $queryRaw(sql: TemplateStringsArray, since: Date, at: Date) {
      calls.reads++;
      if (options.failFirst && calls.reads === 1) throw new Error('snapshot unavailable');
      asOf = at;
      assert.equal(asOf.getTime() - since.getTime(), 24 * hour);
      const statement = sql.join('?');
      assert.match(statement, /NOT e\.dry_run AND e\.remote_writes_enabled/);
      assert.match(statement, /e\.shops_unverified IS NOT NULL/);
      assert.match(statement, /outcome <> 'simulation'/);
      assert.match(statement, /l\.shop_id = s\.shop_id AND l\.app_shop_id = s\.app_shop_id AND l\.brand_id = b\.id/);
      return rows.map(({ age, ...row }) => ({
        ...row, recordedAt: age === null ? null : new Date(asOf.getTime() - age),
      }));
    },
    storeEmergency: { async findMany({ where }: { where: unknown }) {
      calls.emergencies++;
      assert.deepEqual(where, storeEmergencyLiveWhere());
      return options.emergencies ?? [];
    } },
    storeCrClosure: { async findMany({ where }: { where: unknown }) {
      calls.cr++;
      assert.deepEqual(where, activeCrClosureWhere(asOf));
      return (options.cr ?? []).map(shopId => ({ shopId }));
    } },
  };
  const service = new StoreMonitorService(prisma as never);
  return {
    calls,
    read: (query: Partial<StoreMonitorQuery> = {}) => service.read(Object.assign(new StoreMonitorQuery(), query)),
  };
}

test('current brand and shop emergencies supersede CR and earlier evidence, without leaking to a reassigned store', async () => {
  const other = { brandKey: 'brand-b', brandId: '102', brandName: 'Marca Azul' };
  const { read } = monitor([
    shop(1), shop(2, { age: null }), shop(3, other), shop(4, { ...other, outcome: 'closed', reason: 'biz_closed' }),
    shop(5, other),
  ], {
    emergencies: [
      { mode: 'all_brand', brandId: 'brand-a', targets: [] },
      { mode: 'shop_list', brandId: 'brand-b', targets: [{ shopId: 'uuid-3' }] },
      { mode: 'shop_list', brandId: 'brand-a', targets: [{ shopId: 'uuid-5' }] },
    ],
    cr: ['uuid-1', 'uuid-3', 'uuid-4'],
  });
  const { response } = await read();
  assert.deepEqual(response.counts, { total: 5, protected: 4, open: 1, closed: 0, unknown: 0 });
  const byShop = new Map(response.rows.map(row => [row.shopId, row.reason]));
  assert.deepEqual([1, 2, 3, 4, 5].map(n => byShop.get(shop(n).shopId)),
    ['emergency', 'emergency', 'emergency', 'cr', 'biz_open']);
  assert.deepEqual(response.rows.map(r => r.state), ['protected', 'protected', 'protected', 'protected', 'open']);
});

test('the window includes its exact boundary and only paired confirmations count as verified', async () => {
  const { read } = monitor([
    shop(1, { age: hour }), shop(2, { age: hour + 1, outcome: 'closed', reason: 'biz_closed', code: '999' }),
    shop(3, { age: 24 * hour }), shop(4, { age: null }), shop(5, { live: false, age: null }),
    shop(6, { outcome: 'failed', reason: 'biz_open' }), shop(7, { outcome: 'opened', reason: 'biz_closed' }),
  ]);
  const { response } = await read({ hours: 1 });
  assert.deepEqual(response.counts, { total: 7, open: 1, closed: 0, protected: 0, unknown: 6 });
  assert.equal(response.liveStores, 6);
  assert.equal(response.lastVerified?.getTime(), response.asOf.getTime() - hour);
  const byShop = new Map(response.rows.map(row => [row.shopId, row]));
  assert.deepEqual([1, 2, 3, 4, 5, 6, 7].map(n => byShop.get(shop(n).shopId)?.reason),
    ['biz_open', 'stale', 'stale', 'missing', 'inactive', 'unverified', 'unverified']);
  assert.equal(byShop.get(shop(2).shopId)?.code, null);
  const broad = await read({ hours: 24 });
  assert.deepEqual(broad.response.counts, { total: 7, open: 2, closed: 1, protected: 0, unknown: 4 });
  assert.equal(broad.response.rows[0].shopId, shop(2).shopId);
  assert.equal(broad.response.rows[0].code, null);
});

test('opening rejections count as closed without claiming a verified reading, respecting filters and protections', async () => {
  const refusal = { outcome: 'failed', reason: 'request', code: '11040' };
  const { read } = monitor([
    shop(1, refusal), shop(2, { ...refusal, code: '11010' }), shop(3, { ...refusal, age: hour + 1 }),
    shop(4, { outcome: 'closed', reason: 'biz_closed', age: 60_000 }),
    shop(5, { ...refusal, city: 'Tijuana', code: '58001' }), shop(6, refusal), shop(7, refusal),
  ], { cr: ['uuid-6'], emergencies: [{ mode: 'shop_list', brandId: 'brand-a', targets: [{ shopId: 'uuid-7' }] }] });
  const { response, download } = await read({ hours: 1, city: 'Mérida', state: 'closed', group: 'city' });
  assert.deepEqual(response.counts, { total: 6, open: 0, closed: 3, protected: 2, unknown: 1 });
  assert.equal(response.closedByRejection, 2);
  assert.equal(response.total, 3);
  assert.equal(response.groups[0].closed, 3);
  assert.equal(response.lastVerified?.getTime(), response.asOf.getTime() - 60_000);
  assert.deepEqual(download().map(r => [r.reason, r.code]), [
    ['opening_rejected', '11040'], ['opening_rejected', '11010'], ['biz_closed', null],
  ]);
  const tij = (await read({ city: 'Tijuana' })).response;
  assert.equal(tij.closedByRejection, 1);
  assert.equal(tij.lastVerified, null);
});

test('technical failures and missing acknowledgments remain unknown', async () => {
  const { read } = monitor([
    ...['10005', '10101', 'HTTP 429', 'HTTP 503', '0', ''].map((code, i) =>
      shop(i + 1, { outcome: 'failed', reason: 'request', code })),
    shop(7, { outcome: 'unverified', reason: 'no_ack', code: '11040' }),
    shop(8, { outcome: 'failed', reason: 'request' }),
  ]);
  const { response } = await read();
  assert.equal(response.closedByRejection, 0);
  assert.equal(response.counts.unknown, 8);
  assert.equal(response.lastVerified, null);
});

test('failed authentication, pending verification, previous blocks and identity errors never imply closure', async () => {
  const { read } = monitor([
    shop(1, { outcome: 'failed', reason: 'auth', code: '10101' }),
    shop(2, { outcome: 'pending', reason: null }), shop(3, { outcome: 'cr', reason: 'cr' }),
    shop(4, { outcome: 'emergency', reason: 'emergency' }), shop(5, { outcome: 'unverified', reason: 'identity' }),
    shop(6, { outcome: 'configuration', reason: 'configuration' }), shop(7, { outcome: 'unverified', reason: 'no_ack' }),
  ]);
  const { response } = await read();
  assert.equal(response.lastVerified, null);
  assert.equal(response.counts.unknown, 7);
  assert.deepEqual(response.rows.map(r => r.reason),
    ['auth', 'pending', 'previous_cr', 'previous_emergency', 'identity', 'configuration', 'no_ack']);
  assert.equal(response.rows[0].code, '10101');
  for (const key of ['id', 'brandKey', 'search', 'live', 'protection', 'outcome']) {
    assert.ok(!(key in response.rows[0]));
  }
});

test('country, brand, city, accent-insensitive search and state filters compose without shrinking the summary by state', async () => {
  const { read } = monitor([
    shop(1, { name: 'Café Norte' }), shop(2, { name: 'Café Sur', outcome: 'closed', reason: 'biz_closed' }),
    shop(3, { name: 'Café Centro', city: 'Morelia' }), shop(4, { name: 'Bodega' }),
    shop(5, { brandKey: 'brand-b', brandId: '102', brandName: 'Marca Azul', city: null, name: null }),
    shop(6, { brandKey: 'brand-c', brandId: '103', brandName: 'Marca Roja', country: 'CO', city: 'Bogotá' }),
  ]);
  const { response, download } = await read({
    country: 'MX', brandId: '101', city: 'Mérida', search: '  CAFE ', state: 'closed', group: 'city',
  });
  assert.deepEqual(response.brands.map(b => b.id), ['101', '102']);
  assert.deepEqual(response.cities, ['Mérida', 'Morelia']);
  assert.deepEqual(response.counts, { total: 2, open: 1, closed: 1, protected: 0, unknown: 0 });
  assert.deepEqual(response.groups, [{ key: 'Mérida', name: 'Mérida', ...response.counts }]);
  assert.equal(response.total, 1);
  assert.equal(response.rows[0].name, 'Café Sur');
  assert.deepEqual(download(), response.rows);
  for (const search of [shop(5).shopId, shop(5).appShopId, 'Marca Azul']) {
    const single = await read({ search });
    assert.deepEqual(single.response.rows.map(row => row.shopId), [shop(5).shopId]);
  }
  const empty = await read({ country: 'CR', page: 99 });
  assert.equal(empty.response.page, 1);
  assert.deepEqual(empty.response.rows, []);
  assert.equal(empty.response.lastVerified, null);
});

test('pagination clamps to the last page, keeps closed shops first and exports the full sorted selection', async () => {
  const { read } = monitor([
    ...Array.from({ length: 26 }, (_, i) => shop(i + 1, { age: 26 - i })),
    shop(27, { outcome: 'closed', reason: 'biz_closed', age: hour }),
  ]);
  const first = await read();
  const last = await read({ page: 99 });
  assert.equal(first.response.rows.length, 25);
  assert.equal(first.response.rows[0].shopId, shop(27).shopId);
  assert.equal(first.response.rows[1].shopId, shop(26).shopId);
  assert.equal(last.response.page, 2);
  assert.equal(last.response.rows.length, 2);
  assert.deepEqual(last.download(), [...first.response.rows, ...last.response.rows]);
  const open = await read({ page: 2, state: 'open' });
  assert.equal(open.response.total, 26);
  assert.equal(open.response.rows.length, 1);
  assert.equal(open.download().length, 26);
  assert.ok(open.download().every(row => row.state === 'open'));
});

test('concurrent readers share one snapshot, retain independent filters and refresh together on expiry', async t => {
  const { read, calls } = monitor([shop(1), shop(2, { outcome: 'closed', reason: 'biz_closed' })]);
  const [open, closed] = await Promise.all([read({ state: 'open' }), read({ state: 'closed' })]);
  assert.equal(open.response.rows[0].shopId, shop(1).shopId);
  assert.equal(closed.response.rows[0].shopId, shop(2).shopId);
  const cutoff = open.response.asOf.getTime() + 55_000;
  const now = t.mock.method(Date, 'now', () => cutoff - 1);
  await read({ hours: 1 });
  assert.deepEqual(calls, { reads: 1, emergencies: 1, cr: 1 });
  now.mock.mockImplementation(() => cutoff);
  await Promise.all([read(), read({ country: 'CO' }), read({ group: 'city' })]);
  assert.deepEqual(calls, { reads: 2, emergencies: 2, cr: 2 });
});

test('a failed shared read does not cache an empty result or prevent the next attempt', async () => {
  const { read, calls } = monitor([shop(1)], { failFirst: true });
  await Promise.all([assert.rejects(read(), /snapshot unavailable/), assert.rejects(read(), /snapshot unavailable/)]);
  assert.deepEqual(calls, { reads: 1, emergencies: 0, cr: 0 });
  assert.equal((await read()).response.counts.open, 1);
  assert.deepEqual(calls, { reads: 2, emergencies: 1, cr: 1 });
});

test('query defaults and validation constrain hours, pagination and filters', async () => {
  const defaults = new StoreMonitorQuery();
  assert.equal(defaults.hours, 6);
  assert.equal(defaults.page, 1);
  const valid = plainToInstance(StoreMonitorQuery, { hours: '12', page: '2', country: 'MX', state: 'protected' });
  assert.deepEqual(await validate(valid), []);
  assert.equal(valid.hours, 12);
  assert.equal(valid.page, 2);
  const invalid = plainToInstance(StoreMonitorQuery, {
    hours: '48', page: '0', country: 'XX', state: 'failed', group: 'region', search: 'a'.repeat(121),
  });
  assert.deepEqual((await validate(invalid)).map(e => e.property).sort(),
    ['country', 'group', 'hours', 'page', 'search', 'state']);
});
