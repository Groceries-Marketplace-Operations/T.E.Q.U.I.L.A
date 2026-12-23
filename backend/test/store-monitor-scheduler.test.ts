import 'reflect-metadata';
import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { randomBytes } from 'node:crypto';
import { encrypt } from '../src/common/crypto.util';
import { checkStore, StoreMonitorScheduler } from '../src/integrations/store-monitor.scheduler';
import { monitorKey, Reading } from '../src/integrations/store-monitor-readings';
import { StoreMonitorQuery, StoreMonitorService } from '../src/integrations/store-monitor.service';

const store = {
  id: 'local', brandKey: 'uuid-brand', applicationId: 'uuid-app',
  shopId: '5764608074133016120', appShopId: '0097', appId: 'app', ciphertext: null,
};

const encryptionKey = randomBytes(32).toString('hex');
const configured = { ...store, ciphertext: encrypt('mock-secret', encryptionKey) };

test('independent checks only GET auth and detail, preserve IDs, verify closed and never submit a status change', async t => {
  const requests: string[] = [];
  const detail = { shop_id: store.shopId, app_shop_id: store.appShopId, biz_status: 2 };
  t.mock.method(globalThis, 'fetch', async (input: string | URL, init: RequestInit) => {
    const { pathname } = new URL(input);
    requests.push([init.method ?? 'GET', pathname].join(' '));
    const data = pathname.endsWith('refresh') ? { refresh_token: 'mock-refresh' }
      : pathname.endsWith('get') ? { auth_token: 'mock-token' } : detail;
    return new Response(JSON.stringify({ errno: 0, data }));
  });
  const reading = await checkStore(configured, encryptionKey);
  assert.equal(reading.reason, 'biz_closed');
  assert.doesNotMatch(JSON.stringify(reading), /mock-/);
  assert.deepEqual(requests, [
    'GET /v1/auth/authtoken/refresh', 'GET /v1/auth/authtoken/get', 'GET /v1/shop/shop/detail',
  ]);
  detail.biz_status = 1;
  assert.equal((await checkStore(configured, encryptionKey)).reason, 'biz_open');
  detail.shop_id = '5764608074133016121';
  assert.equal((await checkStore(configured, encryptionKey)).reason, 'identity');
});

test('rate limits, missing authorization and configuration do not fabricate closed stores or leak provider errors', async t => {
  const http = t.mock.method(globalThis, 'fetch', async () => new Response('not JSON', { status: 429 }));
  const read = () => checkStore(configured, encryptionKey);
  assert.equal((await read()).reason, 'auth');
  http.mock.mockImplementation(async () => new Response('{"errno":10005}'));
  assert.equal((await read()).code, '10005');
  http.mock.mockImplementation(async () => new Response('{"errno":10101,"errmsg":"mock-secret"}'));
  const auth = await read();
  assert.equal(auth.reason, 'auth');
  assert.equal(auth.code, '10101');
  assert.doesNotMatch(JSON.stringify(auth), /mock-secret/);
  assert.equal((await checkStore(store)).reason, 'configuration');
  assert.equal((await checkStore(configured, 'invalid-key')).reason, 'configuration');
  assert.equal(http.mock.callCount(), 3);
});

test('an active order defers its store and the rest continue without sending any writes', async () => {
  const db = { didiOrderWebhookEvent: { findMany: async () => [store] } };
  const job = new StoreMonitorScheduler(db as never, {} as never);
  const other = { ...store, applicationId: 'other', id: 'other' };
  const result = await job.collect([store, other], Date.now() + 5000);
  assert.deepEqual(result.deferred, [store.id]);
  assert.equal(result.readings.length, 1);
  assert.equal(result.readings[0].key, monitorKey(other));
});

test('no polling on standby, outside production or without the explicit switch', async () => {
  const before = process.env;
  try {
    let claims = 0;
    const job = new StoreMonitorScheduler({} as never, { claim: async () => { claims++; return null; } } as never);
    process.env = { ...before, STORE_MONITOR_READ_ENABLED: 'true', NODE_ENV: 'production', SCHEDULED_JOBS_ENABLED: 'false' };
    await job.tick();
    process.env.SCHEDULED_JOBS_ENABLED = 'true';
    process.env.NODE_ENV = 'development';
    await job.tick();
    process.env.NODE_ENV = 'production';
    delete process.env.STORE_MONITOR_READ_ENABLED;
    await job.tick();
    assert.equal(claims, 0);
    process.env.STORE_MONITOR_READ_ENABLED = 'true';
    await Promise.all([job.tick(), job.tick()]);
    assert.equal(claims, 1);
  } finally { process.env = before; }
});

test('dashboard works without Auto Open and isolates old applications, active blocks and newer refusals', async () => {
  const at = Date.now() - 30000;
  const stores = Array.from({ length: 7 }, (_, i) => ({
    ...store, id: String(i), shopId: String(i), brandName: 'Shop', country: 'MX', live: false,
    recordedAt: i < 3 ? null : new Date(i === 3 ? at - 1000 : at + 1000),
    outcome: i === 5 ? 'pending' : 'failed', reason: i === 5 ? 'pending' : 'request', code: '11010',
  }));
  const readings = new Map<string, Reading>();
  stores.forEach((s, i) => {
    const key = monitorKey(i === 1 ? { ...s, applicationId: 'changed' } : s);
    readings.set(key, { key, at: i === 6 ? at + 2000 : at, reason: i === 6 ? 'auth' : 'biz_open' });
  });
  const svc = new StoreMonitorService({
    $queryRaw: async () => stores, storeEmergency: { findMany: async () => [] },
    storeCrClosure: { findMany: async () => [{ shopId: '2' }] },
  } as never, { latest: async () => readings } as never);
  const { response, download } = await svc.read(new StoreMonitorQuery());
  assert.equal(response.independentReadings, 5);
  const byId = new Map(download().map(row => [row.shopId, row]));
  assert.deepEqual(stores.map(s => byId.get(s.id)?.reason), [
    'biz_open', 'inactive', 'cr', 'biz_open', 'opening_rejected', 'biz_open', 'auth',
  ]);
  assert.equal(byId.get('4')?.source, 'auto_open');
  assert.equal(byId.get('0')?.source, 'monitor');
  assert.equal(response.closedByRejection, 1);
});
