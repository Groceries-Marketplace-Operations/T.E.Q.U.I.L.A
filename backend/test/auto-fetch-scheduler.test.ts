import { strict as assert } from 'node:assert';
import { test, type TestContext } from 'node:test';
import { AutoFetchScheduler } from '../src/integrations/auto-fetch.scheduler';
import { AutoFetchService } from '../src/integrations/auto-fetch.service';

const minute = 60_000;
const now = Date.parse('2026-12-28T09:00:00Z');
const due = new Date(now);
const old = new Date(now - 4 * 24 * 60 * minute);
const row = (id: string, status = 'running') => ({
  id, status, poolId: 'mx', trigger: 'scheduled', createdAt: old, startedAt: status === 'running' ? old : null,
  finishedAt: null as Date | null, cancelRequested: false, errorMessage: null as string | null,
});

function fixture(t: TestContext) {
  t.mock.timers.enable({ apis: ['Date'], now });
  const pool = { id: 'mx', active: true, country: 'MX', kind: 'menu', nextRunAt: due, lastRunAt: old,
    timezone: 'America/Mexico_City', executionHour: 3, executionMinute: 0, executionTimes: ['03:00', '05:30'] };
  const executions: ReturnType<typeof row>[] = [];
  const offers: string[] = [];
  const states = new Map<string, string>();
  let lock = Promise.resolve();
  const prisma = {
    async $transaction(fn: (tx: any) => Promise<any>) {
      const pending = lock.then(() => fn(prisma));
      lock = pending.then(() => undefined, () => undefined);
      return pending;
    },
    async $queryRaw(sql: TemplateStringsArray, id: string) {
      assert.match(sql.join('?'), /auto_fetch_pool.*FOR UPDATE/);
      assert.equal(id, pool.id);
    },
    autoFetchPool: {
      upsert: async () => pool,
      findUnique: async () => ({ ...pool }),
      findMany: async () => pool.active && +pool.nextRunAt <= Date.now() ? [{ ...pool }] : [],
      update: async ({ data }: any) => Object.assign(pool, data),
      updateMany: async ({ where, data }: any) => {
        if (!pool.active || +pool.nextRunAt !== +where.nextRunAt) return { count: 0 };
        Object.assign(pool, data);
        return { count: 1 };
      },
    },
    autoFetchExecution: {
      findFirst: async ({ where }: any) => executions.slice().reverse().find(e => where.trigger
        ? e.trigger === where.trigger && e.createdAt >= where.createdAt.gte
        : where.status.in.includes(e.status)),
      findMany: async ({ where }: any) => executions.filter(e => where.status.in.includes(e.status)
        && !e.finishedAt && e.createdAt <= where.createdAt.lte
        && (!e.startedAt || e.startedAt <= where.OR[1].startedAt.lte))
        .map(({ id, status, startedAt, cancelRequested }) => ({ id, status, startedAt, cancelRequested })),
      create: async ({ data }: any) => {
        const execution = { ...row(String(executions.length + 1), 'pending'), ...data, createdAt: new Date() };
        executions.push(execution);
        return execution;
      },
      updateMany: async ({ where, data }: any) => {
        const execution = executions.find(e => e.id === where.id && e.status === where.status
          && e.cancelRequested === where.cancelRequested && e.finishedAt === where.finishedAt
          && e.startedAt === where.startedAt);
        if (execution) Object.assign(execution, data);
        return { count: execution ? 1 : 0 };
      },
      deleteMany: async ({ where }: any) => {
        assert.deepEqual(where.status.in.sort(), ['cancelled', 'done', 'failed', 'partial_success']);
        assert.equal(+where.finishedAt.lt, now - 30 * 24 * 60 * minute);
      },
    },
  };
  const queue = {
    async add(name: string, data: any, options: any) {
      assert.equal(name, 'fetch-' + pool.kind);
      assert.equal(options.jobId, data.executionId);
      assert.equal(options.attempts, 1);
      assert.equal(pool.lastRunAt, old);
      offers.push(data.executionId);
      states.set(data.executionId, 'waiting');
    },
    async getJob(id: string) {
      const state = states.get(id);
      if (state === 'redis-error') throw new Error('Redis unavailable');
      if (!state) return undefined;
      return { getState: async () => state };
    },
  };
  const service = new AutoFetchService(prisma as never, queue as never);
  return { pool, executions, offers, states, prisma, queue, service,
    scheduler: new AutoFetchScheduler(prisma as never, service) };
}

test('busy pool preserves the due time, then one enqueue advances to the next menu slot', async t => {
  const { pool, executions, offers, states, scheduler } = fixture(t);
  executions.push(row('old'));
  states.set('old', 'active');
  await scheduler.scheduleDuePools();
  assert.equal(pool.nextRunAt, due);
  assert.equal(pool.lastRunAt, old);
  assert.equal(offers.length, 0);
  executions[0].status = 'done';
  t.mock.timers.tick(minute);
  await Promise.all([scheduler.scheduleDuePools(), scheduler.scheduleDuePools()]);
  assert.deepEqual(offers, ['2']);
  assert.equal(+pool.lastRunAt, now + minute);
  assert.equal(pool.nextRunAt.toISOString(), '2026-12-28T11:30:00.000Z');
});

test('manual requests and cron replicas reserve the same pool once, stale ticks cannot enqueue', async t => {
  const { pool, service, prisma, queue, offers } = fixture(t);
  pool.kind = 'stores';
  const other = new AutoFetchService(prisma as never, queue as never);
  const results = await Promise.allSettled([service.runScheduled('mx', due), other.runScheduled('mx', due), other.runNow('mx')]);
  assert.deepEqual(results.map(r => r.status), ['fulfilled', 'fulfilled', 'rejected']);
  assert.equal(await service.runScheduled('mx', due), null);
  assert.deepEqual(offers, ['1']);
  assert.equal(+pool.nextRunAt, now + 24 * 60 * minute);
});

test('lost enqueue acknowledgement retains pending and recovers the watermark without replay', async t => {
  const { pool, executions, queue, scheduler } = fixture(t);
  const enqueue = t.mock.method(queue, 'add', async () => { throw new Error('lost reply'); });
  await scheduler.scheduleDuePools();
  assert.equal(pool.nextRunAt, due);
  assert.equal(pool.lastRunAt, old);
  assert.equal(executions[0].status, 'pending');
  await scheduler.scheduleDuePools();
  Object.assign(executions[0], { status: 'done', startedAt: due, finishedAt: new Date() });
  await scheduler.scheduleDuePools();
  assert.equal(enqueue.mock.callCount(), 1);
  assert.equal(+pool.lastRunAt, now);
  assert.ok(pool.nextRunAt > due);
});

test('a schedule edit while the queue is responding wins over the old cron tick', async t => {
  const { pool, queue, scheduler } = fixture(t);
  const edited = new Date(now + 12 * 60 * minute);
  const enqueue = t.mock.method(queue, 'add', async () => { pool.nextRunAt = edited; });
  await scheduler.scheduleDuePools();
  assert.equal(enqueue.mock.callCount(), 1);
  assert.equal(pool.nextRunAt, edited);
});

test('missing job that had already started is closed without running the same occurrence again', async t => {
  const { pool, executions, offers, scheduler } = fixture(t);
  executions.push({ ...row('started'), createdAt: due, startedAt: due });
  t.mock.timers.tick(10 * minute);
  await scheduler.scheduleDuePools();
  assert.equal(executions[0].status, 'running');
  t.mock.timers.tick(5 * minute);
  await scheduler.scheduleDuePools();
  assert.equal(executions[0].status, 'failed');
  assert.equal(+pool.lastRunAt, now);
  assert.ok(pool.nextRunAt > due);
  assert.deepEqual(offers, []);
});

test('never-started pending is held during grace and consumes no slot until absence is confirmed', async t => {
  const { pool, executions, offers, queue, scheduler } = fixture(t);
  const enqueue = t.mock.method(queue, 'add', async () => { throw new Error('offline'); });
  await scheduler.scheduleDuePools();
  enqueue.mock.restore();
  for (let i = 0; i < 2; i++) {
    t.mock.timers.tick(5 * minute);
    await scheduler.scheduleDuePools();
    assert.equal(pool.nextRunAt, due);
    assert.equal(executions[0].status, 'pending');
  }
  t.mock.timers.tick(5 * minute);
  await scheduler.scheduleDuePools();
  assert.equal(executions[0].status, 'failed');
  assert.deepEqual(offers, ['2']);
  assert.equal(executions[1].status, 'pending');
});

test('startup and recurring checks preserve live or ambiguous jobs, never replay terminal or missing rows', async t => {
  const { executions, states, service, offers } = fixture(t);
  const keep = ['active', 'delayed', 'waiting', 'waiting-children', 'prioritized', 'unknown', 'redis-error'];
  for (const state of [...keep, 'completed', 'failed']) {
    executions.push(row(state, state === 'waiting' ? 'pending' : 'running'));
    states.set(state, state);
  }
  executions.push(row('absent'), { ...row('stop'), cancelRequested: true });
  await service.onModuleInit();
  assert.deepEqual(executions.slice(-4).map(e => e.status), ['failed', 'failed', 'running', 'running']);
  states.set('absent', 'redis-error');
  t.mock.timers.tick(5 * minute);
  await service.reconcileOrphanedExecutions();
  states.delete('absent');
  await service.reconcileOrphanedExecutions();
  assert.deepEqual(executions.slice(-2).map(e => e.status), ['running', 'cancelled']);
  t.mock.timers.tick(5 * minute);
  await service.reconcileOrphanedExecutions();
  assert.equal(executions.find(e => e.id === 'absent')?.status, 'failed');
  for (const state of keep) assert.equal(executions.find(e => e.id === state)?.status, state === 'waiting' ? 'pending' : 'running');
  assert.deepEqual(offers, []);
});

test('worker progress after the snapshot wins over reconciliation and cleanup only removes terminal rows', async t => {
  const { queue, executions, service, scheduler } = fixture(t);
  executions.push(row('race', 'pending'));
  t.mock.method(queue, 'getJob', async () => {
    Object.assign(executions[0], { status: 'running', startedAt: new Date() });
    return { getState: async () => 'failed' };
  });
  await service.reconcileOrphanedExecutions();
  assert.equal(executions[0].status, 'running');
  await scheduler.cleanup();
});
