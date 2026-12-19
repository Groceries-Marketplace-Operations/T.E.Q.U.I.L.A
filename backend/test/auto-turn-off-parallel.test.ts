import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { Prisma } from '@prisma/client';
import { AutoTurnOffCoordinator } from '../src/integrations/auto-turn-off.processor';
import { AutoTurnOffShopProcessor } from '../src/integrations/auto-turn-off-shop.processor';
import { STOCK_REQUEST_COOLDOWN_MS, waitForShopStockSlot } from '../src/integrations/auto-turn-off-stock-limiter';

test('stock requests to the same shop are separated by the Redis cooldown', async () => {
  let now = 0;
  const reserved = new Map<string, number>();
  const registered: string[] = [];
  const store = {
    defineCommand: (name: string, definition: { lua: string }) => {
      registered.push(name);
      assert.match(definition.lua, /redis\.call\('PTTL'/);
      assert.match(definition.lua, /redis\.call\('SET'/);
    },
    runCommand: async (_name: string, [key, duration]: string[]) => {
      const expiry = reserved.get(key) ?? 0;
      if (expiry > now) return expiry - now;
      reserved.set(key, now + Number(duration));
      return 0;
    },
  };
  const waits: number[] = [];
  const pause = async (ms: number) => { waits.push(ms); now += ms; };
  const ensureActive = async () => {};

  await waitForShopStockSlot(store, 'app', 'shop-a', ensureActive, pause);
  await waitForShopStockSlot(store, 'app', 'shop-b', ensureActive, pause);
  assert.equal(now, 0, 'different shops can run immediately');
  await waitForShopStockSlot(store, 'app', 'shop-a', ensureActive, pause);
  assert.equal(now, STOCK_REQUEST_COOLDOWN_MS);
  assert.ok(waits.every(ms => ms <= 5_000));
  assert.deepEqual(registered, ['reserveAutoTurnOffStockSlot']);
});

test('coordinator queues all mapped shops in batches instead of one at a time', async () => {
  const shopIds = Array.from({ length: 205 }, (_, index) => `shop-${index}`);
  const batches: Array<Array<{ data: { shopExecutionId: string }; opts: { jobId: string } }>> = [];
  let createdShops: Array<{ id: string; shopId: string }> = [];
  const execution = {
    id: 'execution-1', status: 'running', trigger: 'scheduled',
    pool: { country: 'MX' },
    rule: {
      id: 'rule-1', name: 'Oxxo', brandId: 'brand-1', brand: { application: { appId: 'app', appSecret: 'secret' } },
      stockEndpoint: 'setstockSync', shopIds, upcs: ['upc-1', 'upc-2'], nextRunAt: new Date(), endsAt: null,
    },
  };
  const prisma = {
    autoTurnOffExecution: {
      updateMany: async () => ({ count: 1 }),
      findUnique: async () => execution,
    },
    autoTurnOffRule: { update: async () => ({}) },
    shop: { findMany: async () => shopIds.map(shopId => ({ shopId, appShopId: `app-${shopId}` })) },
    $transaction: async (action: (tx: any) => Promise<void>) => action({
      autoTurnOffExecution: { findUnique: async () => ({ status: 'running' }), update: async () => ({}) },
      autoTurnOffShopExecution: { createMany: async ({ data }: any) => { createdShops = data; } },
    }),
  };
  const queue = {
    addBulk: async (jobs: any[]) => { batches.push(jobs); },
    add: async () => { throw new Error('advance job is unnecessary for mapped shops'); },
  };
  const coordinator = new AutoTurnOffCoordinator(prisma as any, { get: () => '' } as any, queue as any);
  await coordinator.process(execution.id);

  assert.equal(createdShops.length, 205);
  assert.deepEqual(batches.map(batch => batch.length), [100, 100, 5]);
  const queuedIds = batches.flat().map(job => job.data.shopExecutionId);
  assert.equal(new Set(queuedIds).size, 205);
  assert.deepEqual(new Set(queuedIds), new Set(createdShops.map(shop => shop.id)));
});

test('a shop worker only loads its own target and checks for remaining work without a recount', async () => {
  let checks = 0;
  const db = {
    autoTurnOffShopExecution: {
      updateMany: async () => ({ count: 1 }),
      findUnique: async ({ select }: Prisma.AutoTurnOffShopExecutionFindUniqueArgs) => {
        if (select?.executionId) return { executionId: 'run' };
        const rule = (select?.execution as Prisma.AutoTurnOffExecutionDefaultArgs).select?.rule;
        const fields = (rule as Prisma.AutoTurnOffRuleDefaultArgs).select;
        assert.ok(fields?.upcs && fields.stockEndpoint && fields.brand);
        assert.ok(!fields.shopIds && !fields.resolvedShopIds);
        return {
          id: 'shop-run', shopId: 'store', appShopId: null,
          execution: { id: 'run', rule: { brand: { application: null }, upcs: ['001'] } },
        };
      },
    },
    $executeRaw: async () => 1,
    $queryRaw: async (query: Prisma.Sql) => {
      checks++;
      assert.deepEqual(query.values, ['run']);
      assert.match(query.text, /EXISTS/i);
      assert.doesNotMatch(query.text, /COUNT\s*\(/i);
      return [{ phase: 'local' }];
    },
  };
  const processor = new AutoTurnOffShopProcessor(db as never, {} as never, {} as never, {} as never, {} as never);
  await processor.process({ data: { phase: 'local', shopExecutionId: 'shop-run' } } as never);
  assert.equal(checks, 1);
});

test('advance skips inactive executions and rechecks local work after resolving deferred shops', async () => {
  const phases = [[], [{ phase: 'resolve' }], [{ phase: 'local' }]];
  const db = { $queryRaw: async () => phases.shift() };
  const processor = new AutoTurnOffShopProcessor(db as never, {} as never, {} as never, {} as never, {} as never);
  const resolved: string[] = [];
  (processor as any).resolveDeferredShops = async (id: string) => { resolved.push(id); };
  await processor.process({ data: { phase: 'advance', executionId: 'cancelled' } } as never);
  await processor.process({ data: { phase: 'advance', executionId: 'run' } } as never);
  assert.deepEqual(resolved, ['run']);
  assert.equal(phases.length, 0);
});

test('concurrent advances finalize once and notify once when all shops have finished', async () => {
  let finalized = false;
  let notifications = 0;
  const db = {
    $queryRaw: async () => [{ phase: 'finish' }],
    autoTurnOffShopExecution: { findFirst: async () => null },
    autoTurnOffExecution: {
      findUnique: async () => ({
        status: 'running', progressTotal: 8, totalShops: 2,
        pool: { webhookId: 'hook' }, rule: { brand: {} },
        shops: [
          { status: 'done', itemsSucceeded: 2, itemsFailed: 0 },
          { status: 'failed', itemsSucceeded: 0, itemsFailed: 2 },
        ],
      }),
      updateMany: async ({ where, data }: any) => {
        assert.deepEqual(where, { id: 'run', status: 'running' });
        assert.equal(data.status, 'partial_success');
        assert.equal(data.shopsSucceeded, 1);
        assert.equal(data.shopsFailed, 1);
        assert.equal(data.progressCurrent, 8);
        assert.equal(data.progressPercent, 100);
        if (finalized) return { count: 0 };
        finalized = true;
        return { count: 1 };
      },
    },
  };
  const webhooks = { sendToWebhook: async () => { notifications++; } };
  const processor = new AutoTurnOffShopProcessor(db as never, {} as never, webhooks as never, {} as never, {} as never);
  const advance = () => processor.process({ data: { phase: 'advance', executionId: 'run' } } as never);
  await Promise.all([advance(), advance()]);
  assert.equal(notifications, 1);
});
