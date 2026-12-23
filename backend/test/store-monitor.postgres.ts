// Optional local integration check. From backend run
// node --require ts-node/register --require tsconfig-paths/register test/store-monitor.postgres.ts
// Only the isolated development mirror is used. No existing shop or execution data is read.
import { strict as assert } from 'node:assert';
import { spawnSync } from 'node:child_process';
import { test } from 'node:test';
import { StoreMonitorQuery, StoreMonitorService } from '../src/integrations/store-monitor.service';

const tables = ['brand', 'shop', 'auto_open_pool', 'auto_open_pool_brand',
  'auto_open_execution', 'auto_open_brand_execution', 'auto_open_shop_result'];

function observations(parts: TemplateStringsArray, ...params: Date[]) {
  const query = parts.reduce((sql, part, i) => {
    if (!i) return part;
    assert(params[i - 1] instanceof Date);
    return sql + `'${params[i - 1].toISOString()}'::timestamptz` + part;
  }, '');
  const input = `
    BEGIN;
    SET LOCAL search_path = pg_temp, pg_catalog;
    SET LOCAL statement_timeout = '5s';
    ${tables.map(t => `CREATE TEMP TABLE ${t} ON COMMIT DROP AS SELECT * FROM public.${t} WITH NO DATA;`).join('\n')}
    INSERT INTO pg_temp.brand(id, brand_id, brand_name, country)
      VALUES (md5('brand')::uuid, 'B1', 'Brand One', 'MX');
    INSERT INTO pg_temp.shop(id, brand_id, shop_id, app_shop_id, deleted_at)
      SELECT md5(i::text)::uuid, md5('brand')::uuid, (5764700000000000000 + i)::text, i::text,
        CASE WHEN i = 13 THEN now() END FROM generate_series(1, 13) AS i;
    INSERT INTO pg_temp.auto_open_pool(id, name, active, dry_run)
      SELECT md5(name)::uuid, name, true, false FROM (VALUES ('A'),('B')) pools(name);
    INSERT INTO pg_temp.auto_open_pool_brand(pool_id, brand_id)
      SELECT id, md5('brand')::uuid FROM pg_temp.auto_open_pool;
    INSERT INTO pg_temp.auto_open_execution(id, pool_id, dry_run, remote_writes_enabled, shops_unverified, finished_at, created_at)
      SELECT md5(run)::uuid, md5(pool)::uuid, run = 'dry', run <> 'disabled',
        CASE WHEN run <> 'legacy' THEN 0 END, CASE WHEN run <> 'new' THEN now() END, now()
      FROM (VALUES ('old','A'), ('new','B'), ('legacy','A'), ('dry','A'), ('disabled','B')) runs(run,pool);
    INSERT INTO pg_temp.auto_open_brand_execution(id, execution_id, brand_id)
      SELECT id, id, md5('brand')::uuid FROM pg_temp.auto_open_execution;
    INSERT INTO pg_temp.auto_open_shop_result(brand_run_id, shop_id, app_shop_id, outcome, reason, recorded_at)
      SELECT md5(run)::uuid, (5764700000000000000 + i)::text, CASE WHEN i = 4 THEN 'other' ELSE i::text END,
        outcome, reason, now() - age * interval '1 minute'
      FROM (VALUES
        ('old',1,'opened','biz_open',20), ('new',1,'closed','biz_closed',10),
        ('old',2,'opened','biz_open',20), ('new',2,'failed','auth',10),
        ('legacy',3,'opened','biz_open',10), ('new',4,'opened','biz_open',10),
        ('dry',5,'opened','biz_open',10), ('disabled',6,'opened','biz_open',10),
        ('new',7,'simulation','biz_open',10), ('new',8,'opened','biz_open',10),
        ('new',9,'opened','biz_open',-10), ('new',10,'opened','biz_open',1500),
        ('new',11,'pending','pending',10), ('new',12,'opened','biz_open',420),
        ('new',13,'opened','biz_open',10)
      ) results(run, i, outcome, reason, age);
    SELECT json_agg(r) FROM (${query}) AS r;
    ROLLBACK;
  `;
  const result = spawnSync('docker', ['exec', '-i', 'guaro-production-mirror-postgres-1',
    'psql', '-XqAt', '-v', 'ON_ERROR_STOP=1', '-U', 'guaro_mirror', '-d', 'guaro_mirror'],
    { input, encoding: 'utf8', timeout: 20_000 });
  assert.equal(result.status, 0, result.stderr || result.error?.message);
  return JSON.parse(result.stdout, (key, val) => key === 'recordedAt' && val ? new Date(val) : val);
}

test('PostgreSQL resolves overlapping pools, ignores invalid observations and preserves exact shop IDs', async () => {
  const service = new StoreMonitorService({
    $queryRaw: observations,
    storeEmergency: { findMany: async () => [] },
    storeCrClosure: { findMany: async () => [] },
  } as never);
  const { response } = await service.read(new StoreMonitorQuery());
  assert.deepEqual(response.counts, { total: 12, open: 1, closed: 1, protected: 0, unknown: 10 });
  const rows = new Map(response.rows.map(row => [row.appShopId, row]));
  assert.equal(rows.get('1')?.state, 'closed');
  assert.equal(rows.get('1')?.poolName, 'B');
  assert.equal(rows.get('1')?.shopId, '5764700000000000001');
  assert.equal(rows.get('2')?.reason, 'auth');
  for (const id of ['3', '4', '5', '6', '7', '9', '10']) assert.equal(rows.get(id)?.reason, 'missing', id);
  assert.equal(rows.get('8')?.state, 'open');
  assert.equal(rows.get('11')?.reason, 'pending');
  assert.equal(rows.get('12')?.reason, 'stale');
  assert(!rows.has('13'));
});
