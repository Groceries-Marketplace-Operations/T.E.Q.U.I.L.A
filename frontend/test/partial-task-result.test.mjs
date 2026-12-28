import assert from 'node:assert/strict';
import test from 'node:test';
import { partialTaskResult } from '../src/pages/tasks/partial-task-result.ts';

const step = (name, result) => ({
  status: 'done', stepDefinition: { executionType: 'automatic', handler: name ? { name } : undefined }, result,
});
const hours = { total: 351, failed: 2, success: 349, failedShops: [
  { shopId: '1', rows: [7, 5, 7], error: 'private text' },
  { shopId: '2', rows: [8, 'no', -1], uncertain: true },
] };
const file = { fileKey: 'internal.xlsx', totalShops: 12, storedShops: 12, unverified: 3 };

test('only safe counts and Excel rows are exposed for uncertain writes', () => {
  const expected = { kind: 'hours', failed: 2, total: 351, rows: [5, 7, 8], uncertainRows: [8], uncertain: 1 };
  assert.deepEqual(partialTaskResult(step('schedule_update_business_hours', { ...hours, partial: true, uncertain: 1 })), expected);
  assert.deepEqual(partialTaskResult(step(undefined, hours), '🧪 Business Hours Update'), expected);
  for (const name of ['schedule_update_permanent', 'schedule_update_dates']) {
    assert.equal(partialTaskResult(step(name, hours)).kind, 'hours');
  }
});

test('legacy exports with omitted stores and failed local synchronization are visible independently', () => {
  assert.deepEqual(partialTaskResult(step(undefined, file)),
    { kind: 'export', exported: 12, stored: 12, unverified: 3, syncFailed: false });
  assert.ok(partialTaskResult(step('export_shop_list', { ...file, partial: true, unverified: 0, storedShops: 5 })).syncFailed);
  assert.equal(partialTaskResult(step('export_shop_list', { ...file, unverified: 0, otherBrands: 70 })), null);
});

test('completed, recovered, simulated, manual and unrelated steps are not flagged', () => {
  const name = 'schedule_update_business_hours';
  assert.equal(partialTaskResult(step(name, { ...hours, failed: 0, detailRetries: { limited: 9, recovered: 9 } })), null);
  assert.equal(partialTaskResult(step(name, { ...hours, simulation: true })), null);
  assert.equal(partialTaskResult({ ...step(name, hours), status: 'running' }), null);
  assert.equal(partialTaskResult({ ...step(name, hours), stepDefinition: { executionType: 'manual' } }), null);
  for (const other of ['stock_update', 'menu_upload', 'export_brand_menu', undefined]) {
    assert.equal(partialTaskResult(step(other, { ...hours, partial: true }), 'Menu upload'), null);
  }
  assert.equal(partialTaskResult(step('export_brand_menu', file)), null);
  assert.equal(partialTaskResult(step(name, null)), null);
});
