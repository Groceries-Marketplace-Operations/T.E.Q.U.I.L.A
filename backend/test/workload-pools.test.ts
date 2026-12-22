import 'reflect-metadata';
import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { Logger } from '@nestjs/common';
import { pools, roles, poolUrl, limitFor, retryRead, deprioritizeJobs } from '../src/prisma/pool-control';
import { ContainFailure } from '../src/queue/contain-failure';

test('workloads have independent limits and keep connection options', () => {
  const original = 'postgresql://test:x%23abc@127.0.0.1:5432/db?schema=public&sslmode=require&connection_limit=1';
  for (const role of roles) {
    const url = new URL(poolUrl(original, role));
    assert.equal(url.searchParams.get('application_name'), 'tequila-' + role);
    assert.equal(url.searchParams.get('schema'), 'public');
    assert.equal(url.searchParams.get('sslmode'), 'require');
    assert.equal(url.password, 'x%23abc');
    assert.deepEqual(url.searchParams.getAll('connection_limit'), [String(limitFor(role))]);
    assert.equal(url.searchParams.get('pool_timeout'), role === 'jobs' ? '4' : null);
  }
});

test('bounded reads retry an acquisition timeout, never a status or transport error', async () => {
  let attempts = 0;
  const value = await retryRead(async () => {
    if (++attempts === 1) throw {code:'P2024'};
    return 'ok';
  });
  assert.equal(value, 'ok');
  assert.equal(attempts, 2);
  await assert.rejects(retryRead(async () => { attempts++; throw new Error('unknown response'); }), /unknown response/);
  assert.equal(attempts, 3);
  await assert.rejects(retryRead(async () => { attempts++; throw {code:'P2024'}; }, 1));
  assert.equal(attempts, 5);
});

test('pressure is isolated and background work yields to order traffic', async () => {
  const fail = async () => { throw { code: 'P2024' }; };
  await assert.rejects(pools.jobs.measure(fail));
  assert.equal(deprioritizeJobs(), false);
  await assert.rejects(pools.orders.measure(fail));
  assert.equal(deprioritizeJobs(), true);
  assert.equal(pools.orders.snapshot().timeouts, 1);
  assert.equal(pools.orders.snapshot().inFlight, 0);
  assert.equal(pools.api.snapshot().timeouts, 0);
});

test('a failed async BullMQ listener cannot cause an unhandled rejection or leak the original error', async t => {
  const log = t.mock.method(Logger, 'error', () => {});
  class Worker {
    @ContainFailure()
    async failed() { throw Object.assign(new Error('private-data'), { code: 'P2024' }); }
  }
  await new Worker().failed();
  assert.equal(log.mock.callCount(), 1);
  const line = String(log.mock.calls[0].arguments[0]);
  assert.match(line, /P2024/);
  assert.doesNotMatch(line, /private-data/);
});
