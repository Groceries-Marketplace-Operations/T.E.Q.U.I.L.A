import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { DetailCooldownError, DidiReadBudget, parseRetryAfterMs } from '../src/shops/didi-read-budget';

const now = Date.UTC(2026, 11, 29, 12);

test('Retry-After accepts HTTP dates or delta seconds, ignoring past and invalid dates', t => {
  t.mock.timers.enable({ apis: ['Date'], now });
  assert.equal(parseRetryAfterMs(' 145 '), 145_000);
  assert.equal(parseRetryAfterMs(new Date(now + 81_000).toUTCString()), 81_000);
  assert.equal(parseRetryAfterMs(new Date(now - 1000).toUTCString()), 0);
  for (const bad of [null, undefined, '', '-9', '2seconds', 'invalid GMT']) {
    assert.equal(parseRetryAfterMs(bad), 0);
  }
});

test('detail spacing limits starts across and within apps while hours receive bounded priority', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now });
  const budget = new DidiReadBudget();
  const starts: string[] = [];
  const queue = (app: string, label: string, hours = false) =>
    budget.read(app, 'detail', async () => { starts.push(label + '@' + (Date.now() - now)); },
      undefined, hours ? 'hours' : 'background');
  const work = [
    queue('A', 'first'), queue('A', 'inventory'), queue('B', 'monitor'),
    ...[1, 2, 3, 4].map(i => queue('A', 'hours' + i, true)),
  ];
  await Promise.resolve();
  assert.deepEqual(starts, ['first@0']);
  // B can start after the global interval. A cannot bypass its own limit.
  for (const gap of [25, 75, 100, 100, 100, 100]) {
    t.mock.timers.tick(gap);
    await Promise.resolve();
  }
  await Promise.all(work);
  assert.deepEqual(starts, [
    'first@0', 'monitor@25', 'hours1@100', 'hours2@200', 'hours3@300', 'inventory@400', 'hours4@500',
  ]);
});

test('limits move queued reads behind Retry-After, leaving other apps, list and auth available', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now });
  const budget = new DidiReadBudget();
  await budget.read('A', 'detail', async () => {});
  let called = false;
  const queued = budget.read('A', 'detail', async () => { called = true; }, undefined, 'hours');
  assert.equal(budget.recordDetailLimit('A', '65'), 65_000);
  assert.equal(budget.recordDetailLimit('A'), 65_000);
  for (let i = 0; i < 12; i++) budget.recordDetailSuccess('A');
  await budget.read('A', 'list', async () => {});
  await budget.read('A', 'auth', async () => {});
  t.mock.timers.tick(25);
  await budget.read('B', 'detail', async () => {});
  t.mock.timers.tick(64_974);
  await Promise.resolve();
  assert.equal(called, false);
  t.mock.timers.tick(1);
  await queued;
  assert.equal(called, true);
  assert.equal(budget.recordDetailLimit('A'), 6_000);
});

test('repeated incidents back off without double-counting a burst, recovery is gradual', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now });
  const budget = new DidiReadBudget();
  for (const gap of [3000, 6000, 12000, 24000, 24000]) {
    assert.equal(budget.recordDetailLimit('A'), gap);
    assert.equal(budget.recordDetailLimit('A'), gap);
    t.mock.timers.tick(gap);
  }
  const starts: number[] = [];
  const read = () => budget.read('A', 'detail', async () => { starts.push(Date.now() - now); });
  await read();
  for (let i = 0; i < 8; i++) budget.recordDetailSuccess('A');
  t.mock.timers.tick(1600);
  await read();
  const queued = read();
  t.mock.timers.tick(800);
  await queued;
  assert.deepEqual(starts.map(at => at - starts[0]), [0, 1600, 2400]);
});

test('an extended pause releases waiters with no requests and cancellation cannot run later', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now });
  const budget = new DidiReadBudget();
  const controller = new AbortController();
  let calls = 0;
  const request = async () => { calls++; };
  budget.recordDetailLimit('A');
  const first = budget.read('A', 'detail', request, controller.signal, 'hours');
  controller.abort();
  await assert.rejects(first, { name: 'AbortError' });
  const second = budget.read('A', 'detail', request, undefined, 'hours');
  budget.recordDetailLimit('A', '312');
  await assert.rejects(second, e => e instanceof DetailCooldownError && e.retryAfterMs === 312_000);
  await assert.rejects(budget.read('A', 'detail', request), DetailCooldownError);
  t.mock.timers.tick(312_000);
  assert.equal(calls, 0);
  await budget.read('A', 'detail', request);
  assert.equal(calls, 1);
});
