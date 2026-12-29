import assert from 'node:assert/strict';
import { test } from 'node:test';
import { hoursRetryState, hoursRetryTime } from '../src/pages/tasks/hours-retry.ts';
import { partialTaskResult } from '../src/pages/tasks/partial-task-result.ts';

const first = '5764607555555555551';
const second = '5764607555555555552';
const pending = {
  pending: 2, total: 68, round: 1, nextRetryAt: '2031-01-01T00:01:00Z',
  shopIds: [first, second], canRetry: false,
};
const now = Date.parse('2031-01-01T00:00:00Z');

test('only the scoped retry metadata can show a retry, never old rate limit logs or raw partial results', () => {
  const task = { status: 'done', stepInstances: [{ result: { failedShops: [{ shopId: first, retryable: true }] } }] };
  assert.equal(hoursRetryState(task, now), null);
  for (const count of [0, -1, NaN, 70]) {
    assert.equal(hoursRetryState({ ...task, hoursRetry: { ...pending, pending: count } }, now), null);
  }
});

test('scheduled and running attempts never show manual retry, even with a stale flag', () => {
  const waiting = hoursRetryState({ status: 'in_progress', hoursRetry: { ...pending, canRetry: true } }, now);
  assert.equal(waiting.phase, 'waiting');
  assert.equal(waiting.round, 1);
  assert.equal(waiting.next, now + 60_000);
  assert.equal(waiting.canRetry, false);
  assert.deepEqual(waiting.shopIds, [first, second]);
  for (const locale of ['es-MX', 'en-US', 'zh-CN']) {
    assert.match(hoursRetryTime(waiting.next, locale), /:\d\d:00/);
  }
  const running = hoursRetryState({ status: 'pending', hoursRetry: { ...pending, nextRetryAt: null, canRetry: true } }, now);
  assert.equal(running.phase, 'running');
  assert.equal(running.canRetry, false);
});

test('the final result requires server authorization and respects the last hold for this scope', () => {
  const task = { status: 'done', hoursRetry: { ...pending, nextRetryAt: null, canRetry: true },
    stepInstances: [{ result: { failedShops: [
      { shopId: first, notBefore: '2031-01-01T00:02:00Z' },
      { shopId: second, notBefore: '2031-01-01T00:03:00Z' },
      { shopId: 'out-of-scope', notBefore: '2031-01-01T01:00:00Z' },
    ] } }] };
  const held = hoursRetryState(task, now);
  assert.equal(held.phase, 'review');
  assert.equal(held.canRetry, false);
  assert.equal(held.next, now + 180_000);
  for (const status of ['failed', 'done']) {
    assert.equal(hoursRetryState({ ...task, status }, held.next).canRetry, true);
    assert.equal(hoursRetryState({ ...task, status, hoursRetry: { ...task.hoursRetry, canRetry: false } }, held.next).canRetry, false);
  }
});

test('fully failed business hours tasks still identify uncertain rows before confirmation', () => {
  const step = { status: 'failed', stepDefinition: { executionType: 'automatic', handler: { name: 'schedule_update_business_hours' } },
    result: { total: 2, failed: 2, failedShops: [{ rows: [8], uncertain: true }, { rows: [9] }] } };
  assert.deepEqual(partialTaskResult(step), {
    kind: 'hours', failed: 2, total: 2, uncertain: 1, uncertainRows: [8], rows: [8, 9],
  });
  assert.equal(partialTaskResult({ ...step, status: 'in_progress' }), null);
});
