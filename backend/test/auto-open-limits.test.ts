import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { AutoOpenLimits } from '../src/integrations/auto-open-limits';
import { openingCounts } from '../src/integrations/auto-open-counts';
import { openingFailure } from '../src/integrations/auto-open-verification';

test('Open and verify share the same 10 global slots, max 4 per app, 2 guarded writes', async () => {
  const limits = new AutoOpenLimits();
  let shops = 0, maxShops = 0, writes = 0, maxWrites = 0, maxApp = 0;
  const perApp = [0, 0, 0];
  await Promise.all(Array.from({ length: 60 }, (_, i) => {
    const app = i % 3;
    return limits.shop(String(app), async () => {
      maxShops = Math.max(maxShops, ++shops);
      maxApp = Math.max(maxApp, ++perApp[app]);
      await limits.write(async () => {
        maxWrites = Math.max(maxWrites, ++writes);
        await new Promise(resolve => setImmediate(resolve));
        writes--;
      });
      perApp[app]--;
      shops--;
    });
  }));
  assert.deepEqual([maxShops, maxApp, maxWrites], [10, 4, 2]);
  await assert.rejects(limits.shop('app', () => limits.write(async () => { throw Error('aborted'); })));
  assert.equal(await limits.shop('app', () => limits.write(async () => 1)), 1);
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
