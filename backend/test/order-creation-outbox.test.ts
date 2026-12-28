import { strict as assert } from 'node:assert';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { BadRequestException } from '@nestjs/common';
import { PrismaClient } from '@prisma/client';
import { CompletionRateOrderService } from '../src/didi-order-webhooks/completion-rate-order.service';
import { OrderCreationOutboxService } from '../src/didi-order-webhooks/order-creation-outbox.service';

const url = process.env.DIDI_CR_OUTBOX_TEST_DATABASE_URL;
const epoch = 1_700_000_000;
const when = (n: number) => new Date((epoch + n) * 1000);
const order = '9223372036854775807';
const shop = '5764607654490537999';
const code = "001'O";

// Only a disposable local database initialized with the outbox migration.
// Never use the regular DATABASE_URL as an implicit test target.
test('PostgreSQL: durable creation, ordering, identity, restart recovery, lock contention and concurrent drains', {
  skip: url ? false : 'Set DIDI_CR_OUTBOX_TEST_DATABASE_URL to a disposable local database',
}, async t => {
  const endpoint = new URL(url!);
  assert.ok(['127.0.0.1', 'localhost'].includes(endpoint.hostname));
  assert.ok(['/audit28', '/cr_lifecycle_test'].includes(endpoint.pathname));
  const db = new PrismaClient({ datasources: { db: { url } } });
  const id = randomUUID();
  const appId = BigInt('0x' + randomUUID().replace(/-/g, '').slice(0, 15)).toString();
  t.after(async () => {
    try {
      await db.$executeRaw`DELETE FROM didi_order_new_cr_outbox WHERE application_id = ${id}::uuid`;
      await db.completionRateOrder.deleteMany({ where: { applicationId: id } });
      await db.didiOrderWebhookRequest.deleteMany({ where: { applicationId: id } });
      await db.application.deleteMany({ where: { id } });
    } finally { await db.$disconnect(); }
  });
  await db.application.create({ data: { id, appId, country: 'MX', appSecret: 'fixture', appName: 'Outbox test' } });
  const outbox = () => new OrderCreationOutboxService(db as never, db as never);
  const service = new CompletionRateOrderService(db as never, {} as never, outbox());
  const event = (orderId: string, status: number, n: number, store = code) => ({
    app_id: appId, app_shop_id: store, type: status === 100 ? 'orderNew' : status === 170 ? 'orderCancel' : 'deliveryStatus',
    timestamp: epoch + n, data: { order_id: orderId, delivery_status: status,
      order_info: { create_time: epoch - 20, shop: { shop_id: shop, app_shop_id: store } } },
  });
  const enqueue = async (orderId: string, n = 0, store = code) => {
    const request = await db.didiOrderWebhookRequest.create({ data: { applicationId: id, type: 'orderNew' } });
    assert.equal(await service.stageCreation(request.id, id, appId, event(orderId, 100, n, store), store, true), true);
    return request.id;
  };
  const read = (orderId: string) => db.completionRateOrder.findUniqueOrThrow({
    where: { applicationId_orderId: { applicationId: id, orderId } },
  });
  const count = async () => (await db.$queryRaw<{ count: number }[]>`
    SELECT count(*)::int AS count FROM didi_order_new_cr_outbox WHERE application_id = ${id}::uuid
  `)[0].count;
  const requestId = await enqueue(order);
  assert.equal((await db.didiOrderWebhookRequest.findUniqueOrThrow({ where: { id: requestId } })).stage, 'shop_resolution');
  await enqueue(order, 10);
  await assert.rejects(enqueue(order, 4, 'wrong'), BadRequestException);
  await assert.rejects(service.record(id, appId, event(order, 200, 8, 'wrong')), BadRequestException);
  assert.equal(await count(), 1);
  assert.equal(await db.completionRateOrder.count({ where: { applicationId: id } }), 0);

  await service.record(id, appId, event(order, 120, -1));
  const initial = await read(order);
  assert.equal(initial.status, 100);
  assert.deepEqual(initial.eventTime, when(0));
  assert.deepEqual(initial.createdTime, when(-20));
  assert.equal(initial.didiShopId, shop);
  await service.record(id, appId, event(order, 120, 4));
  await service.record(id, appId, event(order, 170, 20));
  await service.record(id, appId, event(order, 922, 21));
  await service.record(id, appId, event(order, 200, 23));
  const terminal = await read(order);
  assert.equal(terminal.status, 922);
  assert.deepEqual(terminal.terminalTime, when(20));
  await outbox().recover();
  assert.equal(await count(), 0);
  assert.deepEqual(await read(order), terminal);
  await assert.rejects(enqueue(order, 30, 'wrong'), BadRequestException);

  // The CR row is locked by a different connection. Receipt still commits.
  // A timed-out drain must leave the outbox entry available to another worker.
  await db.$transaction(async tx => {
    await tx.$queryRaw`SELECT id FROM completion_rate_order WHERE application_id=${id}::uuid AND order_id=${order} FOR UPDATE`;
    await enqueue(order, 40);
    await outbox().recover();
    assert.equal(await count(), 1);
  });
  await outbox().recover();
  assert.equal(await count(), 0);
  assert.deepEqual(await read(order), terminal);

  // A pre-existing delivery receives creation metadata without losing progress.
  await service.record(id, appId, event('2', 120, 1));
  await enqueue('2', 9);
  await service.record(id, appId, event('2', 200, 5));
  assert.equal((await read('2')).status, 200);
  await outbox().recover();
  assert.deepEqual((await read('2')).createdTime, when(-20));

  await Promise.all(Array.from({ length: 105 }, (_, i) => enqueue(String(1000 + i))));
  await Promise.all([outbox().recover(), outbox().recover()]);
  assert.equal(await count(), 0);
  assert.equal(await db.completionRateOrder.count({ where: { applicationId: id } }), 107);
  assert.equal((await read('1001')).appShopId, code);
});
