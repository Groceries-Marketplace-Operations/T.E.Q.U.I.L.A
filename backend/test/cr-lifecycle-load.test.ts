import { strict as assert } from 'node:assert';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { BadRequestException } from '@nestjs/common';
import { Prisma, PrismaClient } from '@prisma/client';
import { CompletionRateOrderService, parseLifecycle } from '../src/didi-order-webhooks/completion-rate-order.service';
import { parseJsonKeepingIds } from '../src/queue/handlers/didi-food.util';

const app = '5764607654490537991';
const order = '9223372036854775807';
const shop = '5764607654490537999';
const store = "001'O";
const epoch = 1_700_000_000;
const event = (status: number, seconds: number, orderId = order) => ({
  type: status === 100 ? 'orderNew' : status === 170 ? 'orderCancel' : 'deliveryStatus',
  app_id: app, app_shop_id: store, timestamp: epoch + seconds,
  data: { order_id: orderId, delivery_status: status, ...(status === 100 ? {
    order_info: { create_time: epoch - 20, shop: { shop_id: shop, app_shop_id: store } },
  } : {}) },
});

test('raw IDs stay precise, unsafe numbers and mismatched apps never reach the database', async () => {
  const raw = JSON.stringify(event(100, 0)).replace(/"(\d{19})"/g, '$1');
  const parsed = parseLifecycle(parseJsonKeepingIds(raw), app);
  assert.equal(parsed.orderId, order);
  assert.equal(parsed.didiShopId, shop);
  assert.equal(parsed.appShopId, store);
  const service = new CompletionRateOrderService({} as never, {} as never);
  await assert.rejects(service.record(randomUUID(), app, JSON.parse(raw)), BadRequestException);
  await assert.rejects(service.record(randomUUID(), '123', event(100, 0)), BadRequestException);
  await assert.rejects(service.record(randomUUID(), app, {
    ...event(120, 1), data: { order_id: Number(order), delivery_status: 120 },
  }), BadRequestException);
});

test('a burst uses one bound statement per event without opening interactive transactions', async () => {
  const appId = randomUUID();
  const statements: Prisma.Sql[] = [];
  const db = { $executeRaw: async (parts: TemplateStringsArray, ...values: unknown[]) => {
    statements.push(Prisma.sql(parts, ...values));
    return 1;
  } };
  const service = new CompletionRateOrderService(db as never, {} as never);
  await Promise.all(Array.from({ length: 100 }, (_, i) => service.record(appId, app, event(100, i))));
  assert.equal(statements.length, 100);
  const query = statements[0];
  assert.match(query.sql, /ON CONFLICT \(application_id, order_id\) DO UPDATE/);
  assert.doesNotMatch(query.sql, /pg_advisory|BEGIN|COMMIT/i);
  for (const field of [appId, order, shop, store]) {
    assert.ok(query.values.includes(field));
    assert.ok(!query.sql.includes(field));
  }
});

test('store conflicts return 400, only pre-acquisition P2024 is retried once', async () => {
  let calls = 0;
  const pool = { $executeRaw: async () => {
    calls++;
    throw Object.assign(new Error('pool'), { code: 'P2024' });
  } };
  await assert.rejects(new CompletionRateOrderService(pool as never, {} as never)
    .record(randomUUID(), app, event(100, 1)), /pool/);
  assert.equal(calls, 2);
  const conflict = { $executeRaw: async () => { calls++; return 0; } };
  await assert.rejects(new CompletionRateOrderService(conflict as never, {} as never)
    .record(randomUUID(), app, event(100, 1)), BadRequestException);
  assert.equal(calls, 3);
  const failed = { $executeRaw: async () => { calls++; throw new Error('database'); } };
  await assert.rejects(new CompletionRateOrderService(failed as never, {} as never)
    .record(randomUUID(), app, event(100, 1)), /database/);
  assert.equal(calls, 4);
});

// Use a fresh local test database initialized with the completion_rate_order migration.
// Never use DATABASE_URL. Separate client connections are needed to exercise conflicts.
const url = process.env.CR_LIFECYCLE_TEST_DATABASE_URL;
test('PostgreSQL serializes bursts, preserves terminal metadata, rejects identity conflicts and keeps the progress clock', {
  skip: url ? false : 'Set CR_LIFECYCLE_TEST_DATABASE_URL to a disposable local cr_lifecycle_test database',
}, async t => {
  const endpoint = new URL(url!);
  assert.ok(['127.0.0.1', 'localhost'].includes(endpoint.hostname));
  assert.equal(endpoint.pathname, '/cr_lifecycle_test');
  const db = new PrismaClient({ datasources: { db: { url } } });
  const appA = randomUUID(), appB = randomUUID();
  t.after(async () => {
    try { await db.completionRateOrder.deleteMany({ where: { applicationId: { in: [appA, appB] } } }); }
    finally { await db.$disconnect(); }
  });
  const service = new CompletionRateOrderService(db as never, {} as never);
  const read = (applicationId = appA, orderId = order) => db.completionRateOrder.findUniqueOrThrow({
    where: { applicationId_orderId: { applicationId, orderId } },
  });
  const when = (n: number) => new Date((epoch + n) * 1000);
  await service.record(appA, app, { ...event(120, 5), app_shop_id: null });
  await service.record(appA, app, event(120, 12));
  await service.record(appA, app, event(100, 20));
  const waiting = await read();
  assert.equal(waiting.status, 120);
  assert.deepEqual(waiting.eventTime, when(5));
  assert.deepEqual(waiting.createdTime, when(-20));
  assert.equal(waiting.didiShopId, shop);
  assert.equal(waiting.appShopId, store);
  assert.equal(waiting.terminalTime, null);

  await service.record(appA, app, event(130, 4));
  assert.equal((await read()).status, 120);
  await service.record(appA, app, event(130, 9));
  assert.deepEqual((await read()).eventTime, when(9));
  await service.record(appA, app, event(170, 50));
  const cancelled = await read();
  const claim = await db.completionRateOrder.updateMany({
    where: { id: cancelled.id, updatedAt: cancelled.updatedAt, status: 170 },
    data: { updatedAt: new Date() },
  });
  assert.equal(claim.count, 1);
  await service.record(appA, app, event(922, 51));
  await service.record(appA, app, event(170, 52));
  await service.record(appA, app, event(130, 53));
  const specific = await read();
  assert.equal(specific.status, 922);
  assert.deepEqual(specific.eventTime, when(51));
  assert.deepEqual(specific.terminalTime, when(50));
  await assert.rejects(service.record(appA, app, { ...event(600, 60), app_shop_id: 'another' }), BadRequestException);
  assert.deepEqual(await read(), specific);

  const mixed = [100, 120, 130, 600, 100, 120];
  await Promise.all(Array.from({ length: 240 }, (_, n) =>
    service.record(appB, app, event(mixed[n % mixed.length], n))));
  assert.equal(await db.completionRateOrder.count({ where: { applicationId: appB } }), 1);
  const finished = await read(appB);
  assert.equal(finished.status, 600);
  assert.deepEqual(finished.eventTime, when(237));
  assert.deepEqual(finished.createdTime, when(-20));
  assert.ok(finished.terminalTime);
  assert.ok(finished.terminalTime <= finished.eventTime);
  assert.equal((await read()).status, 922);
});
