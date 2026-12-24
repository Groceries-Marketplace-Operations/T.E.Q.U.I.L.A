import 'reflect-metadata';
import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { gzipSync } from 'node:zlib';
import { NotFoundException } from '@nestjs/common';
import { ROLES_KEY } from '../src/auth/decorators/roles.decorator';
import { CckAttemptController } from '../src/didi-order-webhooks/cck-attempt.controller';
import { CckAttemptService, CCK_BUDGET_BYTES, maskCckSecrets } from '../src/didi-order-webhooks/cck-attempt.service';
import { encodeCckBody, decodeCckBody, displayCckBody } from '../src/didi-order-webhooks/cck-codec';
import { captureForCck, cckOrderEvent } from '../src/didi-order-webhooks/cck-scope';
import { DidiOrderWebhooksService } from '../src/didi-order-webhooks/didi-order-webhooks.service';

const key = '0a'.repeat(32);
const message = '{"order_id":9876543210987654321,"token":"secret","order_price":0}';
const service = (db: unknown) => new CckAttemptService(db as never, { getOrThrow: () => key } as never);
const twelveHours = 43_200_000;

test('CCK is restricted to a single application and exact recipient across event types', () => {
  const id = '4f186224-4245-45da-9939-e216a5c5a7ed';
  assert.equal(captureForCck(id, 'whcck.com', 'menuUpdate'), false);
  assert.equal(captureForCck(id, 'whcck.com', 'orderCancel'), true);
  assert.equal(captureForCck(id, 'whcck.com', 'deliveryStatus'), true);
  assert.equal(captureForCck(id, 'whcck.com.example', 'orderCancel'), false);
  assert.equal(captureForCck('other', 'whcck.com', 'orderCancel'), false);
  assert.deepEqual(Reflect.getMetadata(ROLES_KEY, CckAttemptController), ['super_admin']);
});

test('compressed encrypted capture preserves bytes, HTTP encoding and 64-bit order ids', async () => {
  const bytes = gzipSync(message);
  const encoded = await encodeCckBody(bytes, key);
  assert.ok(!encoded.includes('secret'));
  assert.deepEqual(await decodeCckBody(encoded, key), bytes);
  assert.equal(await displayCckBody(encoded, key, 'gzip'), message);
  await assert.rejects(() => decodeCckBody(encoded, '01'.repeat(32)));
  assert.equal(maskCckSecrets(message), message.replace('secret', '[REDACTED]'));
  assert.equal(maskCckSecrets('Bearer abc.xyz'), 'Bearer [REDACTED]');
  assert.equal(maskCckSecrets('{"token":"part'), '{"token":"[REDACTED]"');
});

test('list limits retention and never selects bodies', async () => {
  let args: any;
  const db = { $transaction: (items: unknown[]) => items,
    $queryRaw: (sql: any) => sql.text?.includes('pg_total_relation_size') ? [{ bytes: 4096 }] : [{ id: 'excluded' }],
    cckWebhookAttempt: {
    count: () => 0, findMany: (q: unknown) => { args = q; return []; },
  }};
  const start = Date.now();
  const page = await service(db).list({ page: 2, limit: 10, result: 'no_response', orderId: ' 001 ' });
  assert.equal(page.retentionHours, 12);
  assert.equal(page.allocatedBytes, 4096);
  assert.equal(args.skip, 10);
  assert.deepEqual(args.where.id.notIn, ['excluded']);
  assert.equal(args.where.httpStatus, null);
  assert.equal(args.where.orderId, '001');
  assert.ok(args.where.sentAt.gte.getTime() >= start - twelveHours);
  assert.equal(args.select.requestEncrypted, undefined);
  assert.equal(args.select.responseEncrypted, undefined);
});

test('detail enforces the same cutoff, masks tokens and handles unreadable responses independently', async () => {
  const start = Date.now();
  const requestEncrypted = await encodeCckBody(Buffer.from(message), key);
  const svc = service({ $queryRaw: () => [{ id: 'excluded' }], cckWebhookAttempt: { findFirst: ({ where }: any) => {
    assert.ok(where.sentAt.gte.getTime() >= start - twelveHours);
    assert.deepEqual(where.id.notIn, ['excluded']);
    return where.id.equals === 'old' ? null : { requestEncrypted, responseEncrypted: 'broken' };
  }}});
  await assert.rejects(() => svc.detail('old'), NotFoundException);
  const detail = await svc.detail('recent');
  assert.ok(!('requestEncrypted' in detail));
  assert.equal(detail.requestBody, message.replace('secret', '[REDACTED]'));
  assert.equal(detail.responseError, 'unreadable');
  assert.equal(detail.responseBody, null);
});

test('cleanup batches oldest rows first and budgets only the CCK table', async () => {
  const queries: any[] = [];
  await service({ $executeRaw: async (q: unknown) => { queries.push(q); return 0; } }).prune();
  assert.equal(queries.length, 3);
  const reconcile = queries.shift();
  assert.match(reconcile.text, /cck_store_confirmation/);
  assert.match(reconcile.text, /orderConfirm/);
  for (const q of queries) {
    assert.match(q.text, /DELETE FROM cck_webhook_attempt/);
    assert.match(q.text, /ORDER BY sent_at, id LIMIT 2000/);
  }
  assert.match(queries[0].text, /sent_at </);
  assert.match(queries[1].text, /pg_column_size\(request_encrypted\)/);
  assert.ok(queries[1].values.includes(CCK_BUDGET_BYTES));
});

test('distinguishes full cancellation and acceptance without rounding order IDs', () => {
  const classify = (status: unknown) => cckOrderEvent(Buffer.from(JSON.stringify({
    type: 'deliveryStatus', data: { order_id: '9876543210987654321', delivery_status: status },
  })));
  for (const status of [170, 901, 902, 921, 922, 923, 961, 971, 981, '170']) {
    assert.equal(classify(status)?.kind, 'cancelled');
    assert.equal(classify(status)?.orderId, '9876543210987654321');
  }
  for (const status of [160, 600, 100, 120, 190, 180, 'cancel', [170], null]) assert.equal(classify(status), null);
  for (const status of [200, '200']) assert.equal(classify(status)?.kind, 'confirmed');
  assert.equal(cckOrderEvent(Buffer.from('{"type":"orderConfirm","data":{"order_id":9223372036854775807}}'))?.kind, 'confirmed');
  assert.equal(cckOrderEvent(Buffer.from('{"type":"orderCancel","data":{}}')), null);
  assert.equal(cckOrderEvent(Buffer.from('{"type":"orderCancel"')), null);
});

test('the inbound webhook deletes all matching CCK retries on store confirmation only and still forwards', async () => {
  const application = { id: '4f186224-4245-45da-9939-e216a5c5a7ed', appId: '123' };
  const removed: string[] = [];
  const forwarded: string[] = [];
  const tx = {
    $executeRaw: async () => 1,
    cckWebhookAttempt: { deleteMany: async ({ where }: any) => removed.push(where.orderId) },
  };
  const db = {
    application: { findFirst: async () => application },
    didiOrderWebhookRequest: { create: async () => ({ id: 'one' }), update: async () => ({}) },
    $transaction: (fn: (trx: typeof tx) => Promise<void>) => fn(tx),
  };
  const forward = { persist: async ({ eventType }: any) => eventType, publish: (id: string) => forwarded.push(id) };
  const lifecycle = { record: async () => true };
  const receiver = new DidiOrderWebhooksService(db as never, { getOrThrow: () => key } as never, undefined,
    forward as never, lifecycle as never);
  const receive = (type: string, delivery_status?: number) => receiver.receive('a'.repeat(43), Buffer.from(JSON.stringify({
    app_id: 123, type, data: { order_id: '9876543210987654321', delivery_status },
  })));
  await receive('orderConfirm');
  await receive('deliveryStatus', 200);
  await receive('deliveryStatus', 120);
  await receive('orderPartialCancel');
  application.id = 'other';
  await receive('orderConfirm');
  assert.deepEqual(removed, ['9876543210987654321', '9876543210987654321']);
  assert.deepEqual(forwarded, ['orderConfirm', 'deliveryStatus', 'deliveryStatus', 'orderPartialCancel', 'orderConfirm']);
});
