import { strict as assert } from 'node:assert';
import { EventEmitter } from 'node:events';
import type { IncomingMessage } from 'node:http';
import * as https from 'node:https';
import { PassThrough } from 'node:stream';
import { test, type TestContext } from 'node:test';
import { gzipSync } from 'node:zlib';
import { encrypt } from '../src/common/crypto.util';
import { CckResponseCapture, collectCckResponse, sendWithCckCapture } from '../src/didi-order-webhooks/cck-attempt-capture';
import { decodeCckBody } from '../src/didi-order-webhooks/cck-codec';
import { DidiOrderForwardingProcessor } from '../src/didi-order-webhooks/didi-order-forwarding.processor';
import * as resolver from '../src/didi-order-webhooks/didi-order-forwarding-url.util';

const KEY = '32'.repeat(32);
const BODY = Buffer.from('{ "type": "orderCancel", "data": { "order_id": 9223372036854775807 } }\n');
const META = {
  deliveryId: '660d8434-271d-45aa-9b09-8c0b628ec145',
  applicationId: '4f186224-4245-45da-9939-e216a5c5a7ed',
  orderId: '9223372036854775807', eventType: 'orderCancel', hostname: 'whcck.com', attempt: 1,
};

function fixture(t: TestContext) {
  const state = {
    id: META.deliveryId, status: 'queued', eventType: META.eventType, orderId: META.orderId,
    targetRevision: 1, hostname: META.hostname, attempts: 0,
    urlEncrypted: encrypt('https://whcck.com/hook?token=secret-url', KEY),
    payloadEncrypted: encrypt(BODY.toString('base64'), KEY),
    target: { applicationId: META.applicationId, enabled: true, revision: 1, timeoutSeconds: 1, retryOnNoResponse: true },
  };
  const attempts: Array<Record<string, any>> = [];
  const calls: string[] = [];
  const db = {
    $transaction: async (run: (tx: unknown) => Promise<unknown>) => run(db),
    $executeRaw: async () => 0,
    $queryRaw: async () => [{ blocked: false }],
    didiOrderWebhookForwardDelivery: {
      findUnique: async ({ select }: any) => {
        assert.ok(select.orderId && select.target.select.applicationId);
        return { ...state };
      },
      update: async ({ data }: any) => Object.assign(state, data),
    },
    cckWebhookAttempt: {
      create: async ({ data }: any) => {
        calls.push('create');
        const id = String(attempts.length + 1);
        attempts.push({ ...data, id });
        return { id };
      },
      updateMany: async ({ where, data }: any) => {
        calls.push('finish');
        return Object.assign(attempts.find(a => a.id === where.id)!, data);
      },
    },
  };
  const processor = new DidiOrderForwardingProcessor(
    db as never, { get: () => 'production', getOrThrow: () => KEY } as never,
  );
  const run = (attemptsMade = 0) => processor.process({
    data: { deliveryId: META.deliveryId }, opts: { attempts: 3 }, attemptsMade,
  } as never);

  // Both address lookup and HTTPS are fakes; no socket or endpoint is used.
  t.mock.method(resolver, 'resolveForwardingAddress', async () => ({ address: '192.0.2.1', family: 4 }));
  const replies: Array<(response: PassThrough) => void> = [];
  const sent: Buffer[] = [];
  let status = 200;
  let networkError = false;
  t.mock.method(https, 'request', (_options: unknown, onResponse: (response: unknown) => void) => {
    const request = Object.assign(new EventEmitter(), {
      destroy() {},
      end(bytes: Buffer) {
        calls.push('send');
        sent.push(Buffer.from(bytes));
        if (networkError) return request.emit('error', new Error('secret-transport'));
        const stream = Object.assign(new PassThrough(), {
          statusCode: status, headers: {
            'content-type': 'application/json; charset=utf-8; secret-header=never',
            'content-encoding': 'gzip', 'set-cookie': 'secret-cookie',
          },
        });
        onResponse(stream);
        const reply = replies.shift();
        if (reply) reply(stream);
        else stream.end();
      },
    });
    return request;
  });
  return {
    attempts, db, calls, state, sent, replies, run, processor,
    status: (value: number) => { status = value; },
    disconnect: () => { networkError = true; },
  };
}

test('CCK captures exact encrypted bodies before and after sending, purging delivery normally', async t => {
  const app = fixture(t);
  const binary = gzipSync(Buffer.from([0xfe, 0xff, 0, 1, 2, 3]));
  app.replies.push(response => {
    response.write(binary.subarray(0, 5));
    response.end(binary.subarray(5));
  });
  await app.run();
  await app.run(1);
  assert.deepEqual(app.calls, ['create', 'send', 'finish']);
  assert.deepEqual(app.sent, [BODY]);
  assert.equal(app.state.status, 'delivered');
  assert.equal(app.state.payloadEncrypted, null);
  const [row] = app.attempts;
  assert.equal(row.deliveryId, META.deliveryId);
  assert.equal(row.orderId, META.orderId);
  assert.equal(row.eventType, 'orderCancel');
  assert.equal(row.attempt, 1);
  assert.equal(row.httpStatus, 200);
  assert.equal(row.errorMessage, null);
  assert.ok(row.sentAt instanceof Date && row.finishedAt instanceof Date && row.durationMs >= 0);
  assert.equal(row.responseBytes, binary.length);
  assert.equal(row.responseTruncated, false);
  assert.equal(row.responseEncoding, 'gzip');
  assert.equal(row.responseContentType, 'application/json; charset=utf-8');
  assert.deepEqual(await decodeCckBody(row.requestEncrypted, KEY), BODY);
  assert.deepEqual(await decodeCckBody(row.responseEncrypted, KEY), binary);
  assert.doesNotMatch(JSON.stringify(row), /secret-|never/);
});

test('HTTP failure and success preserve independent captures even for the same attempt number', async t => {
  const app = fixture(t);
  app.status(503);
  app.replies.push(response => response.end('service unavailable'));
  await assert.rejects(app.run(), /HTTP 503/);
  assert.equal(app.state.status, 'queued');
  app.status(204);
  await app.run();
  assert.deepEqual(app.sent, [BODY, BODY]);
  const [first, second] = app.attempts;
  assert.notEqual(first.id, second.id);
  assert.equal(first.attempt, second.attempt);
  assert.equal(first.httpStatus, 503);
  assert.match(first.errorMessage, /HTTP 503/);
  assert.deepEqual(await decodeCckBody(first.responseEncrypted, KEY), Buffer.from('service unavailable'));
  assert.equal(second.httpStatus, 204);
  assert.equal(second.responseBytes, 0);
  assert.deepEqual(await decodeCckBody(second.responseEncrypted, KEY), Buffer.alloc(0));
});

test('a truncated or interrupted HTTP 2xx does not cause a second send', async t => {
  const app = fixture(t);
  const data = Buffer.alloc(65536, 0xf1);
  app.replies.push(response => {
    response.write(data.subarray(0, 350));
    response.write(Buffer.concat([data.subarray(350), Buffer.from('discard')]));
  });
  await app.run();
  const [attempt] = app.attempts;
  assert.equal(attempt.responseTruncated, true);
  assert.equal(attempt.responseBytes, data.length);
  assert.deepEqual(await decodeCckBody(attempt.responseEncrypted, KEY), data);
  assert.equal(app.state.status, 'delivered');
  assert.equal(app.sent.length, 1);
});

test('partial body survives an abort without leaking the error or changing HTTP success', async t => {
  const app = fixture(t);
  app.replies.push(response => {
    response.write(Buffer.from('partial'));
    response.emit('aborted');
    response.emit('error', new Error('secret-stream'));
  });
  await app.run();
  const [attempt] = app.attempts;
  assert.equal(attempt.httpStatus, 200);
  assert.equal(attempt.responseTruncated, true);
  assert.deepEqual(await decodeCckBody(attempt.responseEncrypted, KEY), Buffer.from('partial'));
  assert.doesNotMatch(attempt.errorMessage, /secret-stream/);
  assert.equal(app.state.status, 'delivered');
});

test('a silent response cannot keep the worker waiting, and exact-limit bodies fit', async () => {
  for (const finish of [false, true]) {
    const stream = Object.assign(new PassThrough(), { headers: {} });
    const capture: CckResponseCapture = {};
    const done = collectCckResponse(stream as unknown as IncomingMessage, capture, 20);
    stream.write(Buffer.alloc(65536));
    if (finish) stream.end();
    await done;
    assert.equal(capture.body?.length, 65536);
    assert.equal(capture.truncated, !finish);
    assert.ok(stream.destroyed);
  }
});

test('transport errors and timeouts are recorded without error details or forced retries', async t => {
  const app = fixture(t);
  app.disconnect();
  await assert.rejects(app.run(1), /Forwarding request failed/);
  const [attempt] = app.attempts;
  assert.equal(attempt.attempt, 2);
  assert.equal(attempt.httpStatus, null);
  assert.equal(attempt.responseEncrypted, null);
  assert.equal(attempt.errorMessage, 'Forwarding request failed');
  assert.equal(app.sent.length, 1);
  await assert.rejects(sendWithCckCapture(app.db as never, KEY, META, BODY,
    async () => { throw new Error('Forwarding request timed out'); }), /timed out/);
  assert.equal(app.attempts[1].errorMessage, 'Forwarding request timed out');
});

for (const [eventType, deliveryStatus] of [
  ['orderNew', undefined], ['shopStatus', undefined], ['orderConfirm', undefined],
  ['orderDelivered', undefined], ['orderPartialCancel', undefined], ['orderFinish', undefined],
  ['deliveryStatus', 200], ['deliveryStatus', 160],
] as const) {
  test('forwards CCK ' + eventType + ' ' + (deliveryStatus ?? '') + ' once without retaining bodies', async () => {
    const writes: string[] = [];
    const db = { cckWebhookAttempt: {
      create: async () => { writes.push('request'); return { id: 'unexpected' }; },
      updateMany: async () => { writes.push('response'); return { count: 0 }; },
    } };
    const body = Buffer.from(JSON.stringify({
      type: eventType, data: { order_id: META.orderId, delivery_status: deliveryStatus },
    }));
    const sends: Array<CckResponseCapture | undefined> = [];
    const status = await sendWithCckCapture(db as never, KEY, { ...META, eventType }, body,
      async capture => { sends.push(capture); return 202; });
    assert.equal(status, 202);
    assert.deepEqual(sends, [undefined]);
    assert.deepEqual(writes, []);
  });
}

test('other applications, destinations and blocked sends create no audit entries', async t => {
  const app = fixture(t);
  app.state.target.applicationId = 'not-cck';
  app.state.eventType = 'orderNew';
  app.state.payloadEncrypted = encrypt(Buffer.from('{"type":"orderNew"}').toString('base64'), KEY);
  await app.run();
  assert.deepEqual(app.calls, ['send']);
  await sendWithCckCapture(app.db as never, KEY, { ...META, hostname: 'other.example' }, BODY,
    async capture => { assert.equal(capture, undefined); return 200; });
  app.state.status = 'queued';
  app.state.target.applicationId = META.applicationId;
  app.state.target.enabled = false;
  await app.run();
  assert.equal(app.attempts.length, 0);
  assert.equal(app.sent.length, 1);
});

test('confirmation excludes every cancellation retry without changing POST results', async t => {
  const app = fixture(t);
  app.db.$queryRaw = async () => [{ blocked: true }];
  let calls = 0;
  for (const attempt of [1, 2]) {
    assert.equal(await sendWithCckCapture(app.db as never, KEY, { ...META, attempt }, BODY,
      async capture => { calls++; assert.equal(capture, undefined); return 503; }), 503);
  }
  assert.equal(app.attempts.length, 0);
  assert.equal(calls, 2);
});

test('capture rejects cancellation messages when the delivery order does not match', async t => {
  const app = fixture(t);
  for (const body of [Buffer.from('{"type":"orderCancel","data":{"order_id":"1"}}'), Buffer.from('oops')]) {
    await sendWithCckCapture(app.db as never, KEY, META, body, async capture => {
      assert.equal(capture, undefined);
      return 200;
    });
  }
  assert.equal(app.attempts.length, 0);
});

for (const operation of ['create', 'updateMany'] as const) {
  test('audit ' + operation + ' failure cannot replay a successful delivery', async t => {
    const app = fixture(t);
    app.db.cckWebhookAttempt[operation] = async () => { throw new Error('secret-db'); };
    await app.run();
    assert.equal(app.state.status, 'delivered');
    assert.equal(app.sent.length, 1);
  });
}
