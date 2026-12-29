import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import type { Queue } from 'bullmq';
import { enqueueStockShops, stockReleaseWindow } from '../src/integrations/auto-turn-off-dispatch';

const start = Date.parse('2026-12-28T19:00:00-06:00');
const rule = {
  id: '80000000-0000-0000-0000-000000000001',
  brandId: 'brand', configVersion: 20,
  stockEndpoint: 'setstockSync',
  stockValue: 0,
  scheduleMode: 'interval',
  nextRunAt: new Date(start + 600_000),
  endsAt: null,
};

async function dispatch(count: number, trigger: string, id = rule.id) {
  const shops = Array.from({ length: count }, (_, n) => ({ id: 'shop-' + n }));
  const batches: Parameters<Queue['addBulk']>[0][] = [];
  const queue = {
    async addBulk(jobs: Parameters<Queue['addBulk']>[0]) {
      batches.push(jobs);
      return [];
    },
  };
  const windowMs = await enqueueStockShops(queue, shops, {
    ...rule, id, nextRunAt: new Date(Date.now() + 600_000),
  }, trigger);
  return { jobs: batches.flat(), batches, windowMs };
}

test('large interval runs use bounded releases across Redis batches with one job per shop', async () => {
  for (const count of [205, 5305, 9000]) {
    const { jobs, batches, windowMs } = await dispatch(count, 'scheduled');
    assert.equal(jobs.length, count);
    assert.ok(batches.every(batch => batch.length <= 100));
    assert.ok(windowMs > 0 && windowMs <= 480_000);
    const times = new Map<number, number>();
    for (const [index, job] of jobs.entries()) {
      assert.equal(job.opts?.jobId, `shop-${index}-local`);
      assert.deepEqual(job.data, {
        phase: 'local', shopExecutionId: 'shop-' + index, queuedBrandId: 'brand', queuedVersion: 20,
      });
      assert.equal(job.opts?.attempts, 1);
      assert.equal(job.opts?.lifo, false);
      assert.equal(job.opts?.timestamp, jobs[0].opts?.timestamp);
      const delay = job.opts?.delay ?? 0;
      assert.ok(delay >= 0 && delay < windowMs);
      if (index && index % 20 === 0) assert.ok(delay > (jobs[index - 1].opts?.delay ?? 0));
      times.set(delay, (times.get(delay) ?? 0) + 1);
    }
    assert.equal(Math.max(...times.values()), 20);
    if (count === 5305) assert.ok(jobs.filter(job => (job.opts?.delay ?? 0) < 60_000).length <= 680);
  }
});

test('rules have stable offsets and manual and immediate shutdowns keep their priority', async () => {
  const first = await dispatch(200, 'scheduled');
  const second = await dispatch(200, 'scheduled');
  assert.deepEqual(first.jobs.map(j => j.opts?.delay), second.jobs.map(j => j.opts?.delay));
  const other = await dispatch(200, 'scheduled', '10000000-0000-0000-0000-000000000001');
  assert.notEqual(first.jobs[0].opts?.delay, other.jobs[0].opts?.delay);
  for (const trigger of ['manual', 'immediate']) {
    const result = await dispatch(200, trigger);
    assert.ok(result.jobs.every(j => !j.opts?.delay && j.opts?.lifo));
  }
});

test('daily times, short runs, expiration and API cooldowns limit the release window', () => {
  const release = (patch: Partial<Omit<typeof rule, 'endsAt'>> & { endsAt?: Date }, count = 9000) =>
    stockReleaseWindow({ ...rule, ...patch }, 'scheduled', count, start);
  assert.equal(release({ scheduleMode: 'daily_times' }), 0);
  assert.equal(release({}, 99), 0);
  assert.equal(release({ nextRunAt: new Date(start - 1000) }), 0);
  assert.equal(release({ endsAt: new Date(start + 60_000) }), 0);
  assert.equal(release({ endsAt: new Date(start + 100_000) }), 39_000);
  assert.equal(release({ nextRunAt: new Date(start + 360_000) }), 299_000);
  assert.equal(release({ stockEndpoint: 'setStock' }), 0);
  assert.equal(release({ stockEndpoint: 'setStock', nextRunAt: new Date(start + 630_000) }), 30_000);
  assert.equal(stockReleaseWindow(rule, 'scheduled', 3000, start, new Date(start - 450_000)), 30_000);
  assert.equal(stockReleaseWindow(rule, 'scheduled', 3000, start, new Date(start - 480_000)), 0);
});
