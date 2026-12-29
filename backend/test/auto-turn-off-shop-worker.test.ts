import { strict as assert } from 'node:assert';
import { test, TestContext } from 'node:test';
import type { Prisma } from '@prisma/client';
import { AutoTurnOffShopProcessor } from '../src/integrations/auto-turn-off-shop.processor';
import { OperationalLeaseService } from '../src/prisma/operational-lease.service';
import { STOCK_REQUEST_COOLDOWN_MS } from '../src/integrations/auto-turn-off-stock-limiter';

// Exercise the real lease lifecycle, rate limiter and API response parser,
// intercepting all I/O at the Prisma, Redis and fetch boundaries.
function fixture(t: TestContext, cancelAtSlot = false) {
  const catalog = Array.from({ length: 205 }, (_, i) => ({
    appItemId: 'item-' + i, upc: '00' + i, name: "Item '" + i,
  }));
  const target = {
    id: 'job', shopId: 'store', appShopId: 'app-store',
    execution: {
      id: 'run', trigger: 'manual',
      rule: {
        id: 'rule', configVersion: 2, brandId: 'brand', stockEndpoint: 'setstockSync', stockValue: 0,
        upcs: catalog.map(item => item.upc),
        brand: { application: { id: 'app', appId: 'public', appSecret: 'fixture' } },
      },
    },
  };
  const events: string[] = [];
  const progress: number[] = [];
  const writes: Prisma.Sql[] = [];
  const updates: Prisma.AutoTurnOffShopExecutionUpdateManyArgs[] = [];
  let active = true;
  let status = 'pending';
  const db = {
    autoTurnOffRule: { findFirst: async () => { events.push('membership'); return null; } },
    autoTurnOffShopExecution: {
      updateMany: async (args: Prisma.AutoTurnOffShopExecutionUpdateManyArgs) => {
        updates.push(args);
        events.push('update');
        const change = args.data.status;
        if (change === 'running' && status !== 'pending') return { count: 0 };
        if (typeof change === 'string') status = change;
        return { count: 1 };
      },
      findUnique: async () => { events.push('target'); return target; },
      findFirst: async (args: Prisma.AutoTurnOffShopExecutionFindFirstArgs) => {
        events.push('guard');
        assert.deepEqual(args, {
          where: { id: 'job', status: 'running', execution: { id: 'run', status: 'running' } },
          select: { id: true },
        });
        return active && status === 'running' ? { id: 'job' } : null;
      },
    },
    brandItem: { findMany: async () => { events.push('catalog'); return catalog; } },
    brandShopItem: { findMany: async () => { events.push('known'); return []; } },
    $executeRaw: async (query: Prisma.Sql) => {
      if (query.text.includes('brand_shop_item')) {
        events.push('persist');
        writes.push(query);
      } else {
        events.push('progress');
        progress.push(Number(query.values[1]));
      }
      return 1;
    },
    $queryRaw: async (query: Prisma.Sql) => {
      if (query.text.includes('auto_turn_off_execution')) {
        events.push('pipeline');
        return [{ phase: 'local' }];
      }
      const action = query.text.trim().split(/\s/)[0];
      events.push(action === 'INSERT' ? 'acquire' : action === 'SELECT' ? 'fence' : 'release');
      const now = new Date();
      return [{
        resourceKey: 'catalog-write:app:app-store', ownerKind: 'auto-turn-off', ownerId: 'job',
        ownerToken: 'fixture', fencingToken: 1n, acquiredAt: now, heartbeatAt: now,
        expiresAt: new Date(now.getTime() + 300_000),
      }];
    },
  };
  const client = {
    defineCommand() {},
    runCommand: async (name: string, args: string[]) => {
      events.push('slot');
      assert.equal(name, 'reserveAutoTurnOffStockSlot');
      assert.deepEqual(args, ['auto-turn-off:stock:public:app-store', String(STOCK_REQUEST_COOLDOWN_MS)]);
      if (cancelAtSlot) active = false;
      return 0;
    },
  };
  t.mock.method(globalThis, 'fetch', async (url: string | URL, init: RequestInit) => {
    const path = new URL(url).pathname;
    if (path.endsWith('/refresh')) return Response.json({ errno: 0, data: { refresh_token: 'fixture' } });
    if (path.endsWith('/get')) return Response.json({ errno: 0, data: { auth_token: 'fixture' } });
    events.push('stock');
    assert.ok(path.endsWith('/setstockSync'));
    const { stock_list } = JSON.parse(String(init.body));
    assert.deepEqual(stock_list, catalog.map(item => ({ app_item_id: item.appItemId, stock: 0 })));
    return Response.json({ errno: 0, data: {
      success: catalog.slice(0, -1).map(item => item.appItemId),
      failed: [{ app_item_id: 'item-204', msg: 'app_item_id does not exist' }],
    } });
  });
  const processor = new AutoTurnOffShopProcessor(
    db as never, { get: () => '' } as never, {} as never,
    new OperationalLeaseService(db as never), { client } as never,
  );
  const run = (extra = {}) => processor.process({ data: { phase: 'local', shopExecutionId: 'job', ...extra } } as never);
  return { run, events, progress, writes, updates };
}

test('one fenced stock request, two progress updates and three bounded writes for 205 observations', async t => {
  const { run, events, progress, writes, updates } = fixture(t);
  await run();
  assert.deepEqual(events, [
    'update', 'target', 'guard', 'guard', 'acquire', 'guard', 'fence', 'catalog', 'known',
    'update', 'progress', 'guard', 'fence', 'slot', 'guard', 'fence', 'stock',
    'persist', 'persist', 'persist', 'update', 'progress', 'fence', 'release', 'pipeline',
  ]);
  assert.deepEqual(progress, [2, 1]);
  assert.deepEqual(updates.map(update => update.data.status), ['running', undefined, 'partial_success']);
  const final = updates[2];
  assert.deepEqual(final.where, { id: 'job', executionId: 'run', status: { in: ['pending', 'running'] } });
  assert.equal(final.data.itemsSucceeded, 204);
  assert.equal(final.data.itemsFailed, 1);
  assert.deepEqual((final.data.result as any).failedItems, [
    { appItemId: 'item-204', upc: '00204', reason: 'app_item_id does not exist' },
  ]);
  const chunks = writes.map(query => {
    assert.match(query.text, /gen_random_uuid\(\)/);
    assert.match(query.text, /ORDER BY item\."appItemId" COLLATE "C"/);
    assert.match(query.text, /ON CONFLICT \(brand_id, shop_id, app_item_id\) DO UPDATE/);
    assert.match(query.text, /last_seen_at = EXCLUDED.last_seen_at, updated_at = EXCLUDED.updated_at/);
    assert.doesNotMatch(query.text, /source\s*=|Item '/);
    assert.deepEqual(query.values.slice(0, 2), ['brand', 'store']);
    assert.ok(query.values[2] instanceof Date);
    return JSON.parse(String(query.values[3]));
  });
  assert.deepEqual(chunks.map(chunk => chunk.length), [100, 100, 5]);
  assert.deepEqual(chunks[0][0], {
    appItemId: 'item-0', upc: '000', name: "Item '0", available: true, lastError: null,
  });
  assert.deepEqual(chunks[2][4], {
    appItemId: 'item-204', upc: '00204', name: "Item '204", available: false, lastError: 'app_item_id does not exist',
  });
  const priorCount = events.length;
  await run();
  assert.deepEqual(events.slice(priorCount), ['update'], 'a duplicate claim performs no additional work');
});

test('a queued store does not send stock after its brand changes or the shop is removed', async t => {
  for (const queuedBrandId of ['previous-brand', 'brand']) {
    const { run, events, writes, updates } = fixture(t);
    await run({ queuedBrandId, queuedVersion: 1 });
    assert.equal(events.includes('membership'), queuedBrandId === 'brand');
    assert.equal(events.includes('stock'), false);
    assert.equal(writes.length, 0);
    assert.equal(updates[1].data.status, 'failed');
  }
});

test('stopping the execution at the Redis reservation prevents stock and probe writes', async t => {
  const { run, events, writes, updates } = fixture(t, true);
  await run();
  assert.deepEqual(events.slice(events.indexOf('slot')), ['slot', 'guard', 'release', 'update', 'pipeline']);
  assert.equal(events.includes('stock'), false);
  assert.equal(writes.length, 0);
  assert.equal(updates[2].data.status, 'cancelled');
});

test('probe writes deduplicate confirmed IDs and ignore accepted, unknown and transient results', async () => {
  const writes: Prisma.Sql[] = [];
  const db = { $executeRaw: async (query: Prisma.Sql) => { writes.push(query); } };
  const processor = new AutoTurnOffShopProcessor(db as never, null!, null!, null!, null!);
  await processor['persistShopItemKnowledge']('brand', 'store',
    ['one', 'two', 'three'].map(appItemId => ({ appItemId, upc: '0001' })),
    {
      success: false, itemsSucceeded: 4, itemsFailed: 2,
      successfulItems: [
        { appItemId: 'one', confirmation: 'confirmed' },
        { appItemId: 'one', confirmation: 'confirmed' },
        { appItemId: 'two', confirmation: 'accepted' },
        { appItemId: 'unknown', confirmation: 'confirmed' },
      ],
      failedItems: [
        { appItemId: 'one', reason: 'app item id not found' },
        { appItemId: 'three', reason: 'temporarily throttled' },
      ],
    });
  assert.equal(writes.length, 1);
  assert.deepEqual(JSON.parse(String(writes[0].values[3])), [
    { appItemId: 'one', name: '0001', upc: '0001', available: false, lastError: 'app item id not found' },
  ]);
});
