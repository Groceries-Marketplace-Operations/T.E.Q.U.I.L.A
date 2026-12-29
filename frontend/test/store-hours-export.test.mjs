import test from 'node:test';
import assert from 'node:assert/strict';
import { exportsStoreHours, storeHoursExport } from '../src/pages/tasks/store-hours-export.ts';
import { partialTaskResult } from '../src/pages/tasks/partial-task-result.ts';

const stepDefinition = { executionType: 'automatic', handler: { name: 'export_shop_list' } };
const specialHours = { dates: 11, closedDates: 2, withDates: 4, empty: 2, unavailable: 1, needsReview: 2 };
const step = {
  status: 'done',
  stepDefinition,
  result: { fileKey: 'stores.xlsx', totalShops: 7, storedShops: 7, unverified: 0, specialHours },
};

test('the store hours hint follows the automatic handler, regardless of the task name', () => {
  assert.equal([{}, { ...stepDefinition, name: 'Another name' }].some(exportsStoreHours), true);
  assert.equal(exportsStoreHours({ ...stepDefinition, executionType: 'manual' }), false);
  assert.equal(exportsStoreHours({ ...stepDefinition, handler: { name: 'schedule_update_dates' } }), false);
  assert.equal(exportsStoreHours(), false);
});

test('legacy downloads, simulations and other tasks do not advertise a special hours sheet', () => {
  assert.equal(storeHoursExport({ ...step, result: { fileKey: 'old.xlsx' } }), null);
  assert.equal(storeHoursExport({ ...step, result: { ...step.result, simulation: true } }), null);
  assert.equal(storeHoursExport({ ...step, result: { specialHours } }), null);
  assert.equal(storeHoursExport({ ...step, status: 'failed' }), null);
  assert.equal(storeHoursExport({ ...step, stepDefinition: undefined }), null);
  assert.equal(storeHoursExport({ ...step, stepDefinition: { ...stepDefinition, handler: { name: 'other' } } }), null);
});

test('calendar warnings stay separate from inventory and stores under review may also have dates', () => {
  assert.equal(partialTaskResult(step), null);
  assert.deepEqual(storeHoursExport(step), specialHours);
  const partial = { ...step, result: { ...step.result, partial: true, unverified: 1 } };
  assert.equal(partialTaskResult(partial).kind, 'export');
  assert.deepEqual(storeHoursExport(partial), specialHours);
});

test('an empty calendar differs from an unavailable calendar and only counters are returned', () => {
  const counts = { dates: 0, closedDates: 0, withDates: 0, empty: 7, unavailable: 0, needsReview: 0 };
  const result = { ...step.result, specialHours: { ...counts, metadata: 'extra' } };
  assert.deepEqual(storeHoursExport({ ...step, result }), counts);
});

test('malformed counts preserve the generic download instead of displaying misleading numbers', () => {
  for (const invalid of [{ empty: -1 }, { dates: 1 }, { unavailable: '1' }, { needsReview: NaN }, { withDates: null }]) {
    const result = { ...step.result, specialHours: { ...specialHours, ...invalid } };
    assert.equal(storeHoursExport({ ...step, result }), null);
  }
});
