import assert from 'node:assert/strict';
import test from 'node:test';
import { measuredRate, stallActive, stallConfig, stalledIds, validStallConfig } from '../src/pages/integrations/cr-stall.ts';

test('legacy brands inherit automatic closure, but explicit opt-out and master off win', () => {
  const base = { crAutoClosureEnabled: true };
  assert.deepEqual(stallConfig(base), { crStallClosureEnabled: true, crStallMinOrders: 3, crStallMinutes: 60 });
  assert.equal(stallActive({ ...base, crStallClosureEnabled: false }), false);
  assert.equal(stallActive({ crAutoClosureEnabled: false }), false);
  assert.equal(stallConfig({ crAutoClosureEnabled: false, crStallClosureEnabled: true }).crStallClosureEnabled, false);
  assert.equal(stallActive({ ...base, crAlertsEnabled: false }), true);
});

test('stall limits are inclusive integers and independent per brand', () => {
  const valid = (crStallMinOrders, crStallMinutes) => validStallConfig({ crStallMinOrders, crStallMinutes });
  assert.ok(valid(1, 5));
  assert.ok(valid(100, 180));
  for (const value of [0, 101, 1.4, NaN]) assert.equal(valid(value, 60), false);
  for (const value of [4, 181, 5.5, NaN]) assert.equal(valid(3, value), false);
});

test('order IDs stay distinct and unrounded and stalled orders never supply a CR denominator', () => {
  const ids = ['9000000000000000001', '9000000000000000002'];
  assert.deepEqual(stalledIds({ stalled: [...ids, ids[0]] }), ids);
  assert.deepEqual(stalledIds(null), []);
  assert.deepEqual(stalledIds({ completed: ids }), []);
  assert.equal(measuredRate({ completed: 0, cancelled: 0, completionRate: 0, orderIds: { stalled: ids } }), null);
  assert.equal(measuredRate({ completed: 0, cancelled: 1, completionRate: 0 }), 0);
  assert.equal(measuredRate({ completed: 1, cancelled: 1, completionRate: 50 }), 50);
});
