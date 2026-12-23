import { pools } from '../src/prisma/pool-control';
import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { AutoOpenLimits } from '../src/integrations/auto-open-limits';
import { openingCounts } from '../src/integrations/auto-open-counts';
import { openingFailure, OpeningRejected, requestOpening, verifyOpening } from '../src/integrations/auto-open-verification';

const ack = { outcome: 'pending', reason: 'pending' } as const;
const opened = { outcome: 'opened', reason: 'biz_open' } as const;

test('three competing apps share 10 global slots, at most 4 per app, 2 guarded writes', async () => {
  const limits = new AutoOpenLimits();
  let shops = 0, maxShops = 0, writes = 0, maxWrites = 0, maxApp = 0;
  const perApp = [0, 0, 0];
  await Promise.all(Array.from({ length: 60 }, (_, i) => {
    const app = i % 3;
    return limits.shop(String(app), async () => {
      maxShops = Math.max(maxShops, ++shops);
      maxApp = Math.max(maxApp, ++perApp[app]);
      await limits.write(String(app), async () => {
        maxWrites = Math.max(maxWrites, ++writes);
        await new Promise(resolve => setImmediate(resolve));
        writes--;
      });
      perApp[app]--;
      shops--;
      return ack;
    });
  }));
  assert.deepEqual([maxShops, maxApp, maxWrites], [10, 4, 2]);
  await assert.rejects(limits.shop('app', () => limits.write('app', async () => { throw Error('aborted'); })));
  assert.equal(await limits.shop('app', () => limits.write('app', async () => ack)), ack);
});

test('cooldown follows repeated 10101 only, manual requests bypass, success or expiry clears', t => {
  const clock = Date.now;
  t.after(() => { Date.now = clock; });
  let now = clock();
  Date.now = () => now;
  const limits = new AutoOpenLimits(5);
  limits.recordAuth('A', true);
  assert.equal(limits.coolingDown('A', true), false);
  limits.recordAuth('A', true);
  assert.equal(limits.coolingDown('A', true), true);
  assert.equal(limits.coolingDown('A', false), false);
  assert.equal(limits.coolingDown('B', true), false);
  now += 5 * 60_000;
  assert.equal(limits.coolingDown('A', true), false);
  limits.recordAuth('A', true);
  limits.recordAuth('A', false);
  assert.equal(limits.coolingDown('A', true), false);
  const disabled = new AutoOpenLimits('0');
  disabled.recordAuth('A', true);
  disabled.recordAuth('A', true);
  assert.equal(disabled.coolingDown('A', true), false);
});

test('missing evidence is unverified, CR and emergency exclusions are not failed writes', () => {
  const counts = openingCounts(9, ['pending','opened','failed','configuration','closed','cr','emergency','unverified']
    .map(outcome => ({ outcome, _count: { _all: 1 } })));
  assert.deepEqual(counts, { totalShops: 9, shopsSkippedEmergency: 1, shopsSkippedCrClosure: 1,
    shopsFailed: 3, shopsWouldOpen: 5, shopsProcessed: 5, shopsOpened: 1,
    shopsPendingVerification: 1, shopsUnverified: 2 });
  assert.deepEqual(openingFailure({ code: 'P2024' }, 'guard'), { reason: 'guard', outcome: 'failed', code: 'P2024' });
});

// Use deterministic clocks for admission and cooldowns; no external HTTP calls.
async function batch(limits: AutoOpenLimits, appId = 'app', size = 20) {
  let active = 0, peak = 0;
  await Promise.all(Array.from({ length: size }, () => limits.shop(appId, async () => {
    peak = Math.max(peak, ++active);
    await Promise.resolve();
    active--;
    return ack;
  })));
  return peak;
}

test('a healthy app borrows idle capacity gradually, then releases it after inactivity', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: 1_000_000 });
  const limits = new AutoOpenLimits();
  for (const expected of [4, 6, 8, 8]) {
    assert.equal(await batch(limits), expected);
    t.mock.timers.tick(1_500);
  }
  t.mock.timers.tick(120_001);
  assert.equal(await batch(limits), 4);
});

test('propagation readbacks do not consume new starts, queued brands cannot bypass a shared cooldown', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 1_000_000 });
  const limits = new AutoOpenLimits();
  await batch(limits);
  const order: string[] = [];
  const next = limits.shop('app', async () => { order.push('next'); return ack; });
  const final = limits.verify('app', async () => { order.push('final'); return opened; });
  await limits.readback('app', async () => { order.push('immediate'); return opened; });
  await limits.shop('other', async () => { order.push('other'); return ack; });
  t.mock.timers.tick(1_499);
  assert.deepEqual(order, ['immediate', 'other']);
  t.mock.timers.tick(1);
  await Promise.all([next, final]);
  assert.deepEqual(order, ['immediate', 'other', 'next', 'final']);
});

test('a detail rate limit delays reads only, while a write rate limit pauses all new starts for that app', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 1_000_000 });
  const limits = new AutoOpenLimits();
  await limits.readback('app', async () => ({ outcome: 'unverified', reason: 'detail', code: '10005' }));
  const order: string[] = [];
  const detail = limits.readback('app', async () => { order.push('detail'); return opened; });
  assert.equal(await batch(limits, 'app', 6), 2);
  await limits.shop('app', async () => ({ outcome: 'failed', reason: 'request', code: 'HTTP 429' }));
  const next = limits.shop('app', async () => { order.push('next'); return ack; });
  await limits.shop('other', async () => { order.push('other'); return ack; });
  t.mock.timers.tick(1_499);
  assert.deepEqual(order, ['other']);
  t.mock.timers.tick(1);
  await Promise.all([detail, next]);
  assert.deepEqual(order, ['other', 'detail', 'next']);
});

test('an ambiguous write or prolonged latency drops to two until recovery; 10101 alone does not', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: 1_000_000 });
  const limits = new AutoOpenLimits();
  await limits.shop('reject', async () => ({ outcome: 'failed', reason: 'auth', code: '10101' }));
  assert.equal(await batch(limits, 'reject', 8), 4);
  await limits.shop('slow', async () => { t.mock.timers.tick(4_100); return ack; });
  assert.equal(await batch(limits, 'slow', 8), 2);
  await limits.shop('app', async () => ({ outcome: 'pending', reason: 'no_ack' }));
  assert.equal(await batch(limits, 'app', 19), 2);
  t.mock.timers.tick(30_000);
  assert.equal(await batch(limits), 2);
  t.mock.timers.tick(1_500);
  assert.equal(await batch(limits), 4);
});

test('pool pressure cuts total slots to four and holds two per app, even after ramp-up', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: 1_000_000 });
  const limits = new AutoOpenLimits();
  await batch(limits);
  t.mock.timers.tick(1_500);
  t.mock.getter(pools.open, 'pressured', () => true);
  let active = 0, peak = 0;
  const perApp = new Map<string, number>();
  const work = ['app', 'b', 'c'].flatMap(app => Array.from({ length: 10 }, () =>
    limits.shop(app, async () => {
      const current = (perApp.get(app) ?? 0) + 1;
      assert.ok(current <= 2);
      perApp.set(app, current);
      peak = Math.max(peak, ++active);
      await Promise.resolve();
      perApp.set(app, perApp.get(app)! - 1);
      active--;
      return ack;
    })));
  await Promise.all(work);
  assert.equal(peak, 4);
});

test('a large app yields free slots to newly queued apps without cancelling in-flight requests', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: 1_000_000 });
  const limits = new AutoOpenLimits();
  await batch(limits);
  t.mock.timers.tick(1_500);
  await batch(limits);
  t.mock.timers.tick(1_500);
  let release!: () => void;
  const pause = new Promise<void>(resolve => { release = resolve; });
  const starts: string[] = [];
  const enter = (app: string) => limits.shop(app, async () => {
    starts.push(app);
    await pause;
    return ack;
  });
  const large = Array.from({ length: 20 }, () => enter('app'));
  const small = [enter('b'), enter('c')];
  assert.deepEqual(starts, [...Array(8).fill('app'), 'b', 'c']);
  release();
  await Promise.all([...large, ...small]);
});

test('an authenticated shop rechecks the throttle before POST without holding a permit or resending', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 1_000_000 });
  const limits = new AutoOpenLimits();
  let release!: () => void;
  const pause = new Promise<void>(resolve => { release = resolve; });
  const sent: string[] = [];
  const first = limits.shop('a', () => limits.write('a', async () => {
    sent.push('first');
    throw new OpeningRejected('10005');
  }));
  const second = limits.shop('a', () => limits.write('a', async () => {
    sent.push('second');
    await pause;
    return ack;
  }));
  const waiting = limits.shop('a', () => limits.write('a', async () => { sent.push('third'); return ack; }));
  const other = limits.shop('b', () => limits.write('b', async () => { sent.push('other'); return ack; }));
  await assert.rejects(first, /10005/);
  await other;
  t.mock.timers.tick(1_499);
  assert.deepEqual(sent, ['first', 'second', 'other']);
  t.mock.timers.tick(1);
  release();
  await Promise.all([second, waiting]);
  assert.deepEqual(sent, ['first', 'second', 'other', 'third']);
});

test('a non-JSON 429 is reported as a rate limit without persisting the response', async t => {
  t.mock.method(global, 'fetch', async () => new Response('redacted', { status: 429 }));
  await assert.rejects(requestOpening('token'), /^Error: HTTP 429$/);
  assert.deepEqual(await verifyOpening({ appShopId: 'app', shopId: 'id' }, 'token'),
    { outcome: 'unverified', reason: 'detail', code: 'HTTP 429' });
  assert.equal(openingFailure(new Error('refresh failed: HTTP 429 (errno=unknown)'), 'auth').code, 'HTTP 429');
});
