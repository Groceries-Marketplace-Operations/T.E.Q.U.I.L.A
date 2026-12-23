import 'reflect-metadata';
import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { Logger } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { AdminService } from '../src/admin/admin.service';
import { pools, roles, poolUrl, limitFor, retryRead, deprioritizeJobs } from '../src/prisma/pool-control';
import { workloadMiddleware } from '../src/prisma/prisma.service';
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
    assert.equal(url.searchParams.get('pool_timeout'), role === 'jobs' || role === 'sftp' ? '4' : null);
  }
});

test('SFTP to API has a separate bounded pool and appears in the admin counters', async () => {
  assert.notEqual(pools.sftp, pools.jobs);
  assert.notEqual(pools.sftp, pools.orders);
  assert.ok(limitFor('sftp') >= 3 && limitFor('sftp') <= 4);
  const db = {
    async $queryRaw(strings: TemplateStringsArray, ...args: unknown[]) {
      assert.deepEqual(Prisma.sql(strings, ...args).values, roles.map(role => 'tequila-' + role));
      return [{ name: 'tequila-sftp', total: 3, busy: 1, waiting: 0, age: 16 }];
    },
  };
  const service = new AdminService(db as never, {} as never, {} as never);
  const { pools: counters } = await service.connectionPools();
  assert.equal(counters.find(p => p.role === 'sftp')?.busy, 1);
  assert.equal(counters.find(p => p.role === 'jobs')?.busy, 0);
});

const uploadCount: Prisma.MiddlewareParams = {
  model: 'SftpApiUpload', action: 'count', runInTransaction: false, args: {}, dataPath: [],
};

test('SFTP retries a pool wait on the standalone read or checkpoint only', async () => {
  const execute = workloadMiddleware('sftp');
  for (const action of ['count', 'update'] as const) {
    let attempts = 0;
    const result = await execute({ ...uploadCount, action }, async () => {
      if (++attempts === 1) throw { code: 'P2024' };
      return 7;
    });
    assert.equal(result, 7);
    assert.equal(attempts, 2);
  }
  let attempts = 0;
  await assert.rejects(execute(uploadCount, async () => {
    attempts++;
    throw { code: 'P2024' };
  }), { code: 'P2024' });
  assert.equal(attempts, 3);
  assert.equal(pools.sftp.snapshot().timeouts, 5);
  assert.equal(pools.sftp.snapshot().inFlight, 0);
  assert.equal(deprioritizeJobs(), false);
});

test('SFTP does not replay transaction statements, raw SQL, inserts or ambiguous errors', async () => {
  const execute = workloadMiddleware('sftp');
  const cases: [Partial<Prisma.MiddlewareParams>, string][] = [
    [{ runInTransaction: true }, 'P2024'],
    [{ action: 'updateMany', runInTransaction: true }, 'P2024'],
    [{ action: 'executeRaw' }, 'P2024'],
    [{ action: 'create' }, 'P2024'],
    [{ action: 'createMany' }, 'P2024'],
    [{ action: 'update' }, 'P1008'],
    [{}, 'ECONNRESET'],
  ];
  for (const [options, code] of cases) {
    let calls = 0;
    await assert.rejects(execute({ ...uploadCount, ...options }, async () => {
      calls++;
      throw { code };
    }), { code });
    assert.equal(calls, 1);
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
