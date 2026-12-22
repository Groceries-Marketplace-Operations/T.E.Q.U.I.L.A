import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { ConfigService } from '@nestjs/config';
import { encrypt } from '../src/common/crypto.util';
import { CompletionRateOrderService, parseLifecycle } from '../src/didi-order-webhooks/completion-rate-order.service';
import { CompletionRateService } from '../src/integrations/completion-rate.service';
import { classifyOrder, evaluateRate, monitoringWindow } from '../src/integrations/completion-rate.util';
import { StoreCrService } from '../src/integrations/store-cr.service';
import { DidiOrderWebhooksService } from '../src/didi-order-webhooks/didi-order-webhooks.service';
import { CANCELLATION_STATUSES } from '../src/didi-order-webhooks/order-status';

const appId = '5764607654490537991';
const orderId = '9223372036854775807';
const second = 1793102400;
const config = new ConfigService({ DCHAT_URL: 'https://dchat.example.test/group/', DCHAT_GROUP_ID: 'common', APP_SECRET_ENCRYPTION_KEY: '42'.repeat(32) });
const event = (type: string, status?: number, timestamp = second) => ({ type, app_id: appId, app_shop_id: 'store-1', timestamp: String(timestamp), data: { order_id: orderId, delivery_status: status,
  ...(type === 'orderNew' ? { order_info: { order_id: orderId, create_time: String(second - 600), shop: { app_shop_id: 'store-1', shop_id: '123' } } } : {}) } });

test('Mexico monitoring boundaries include 06:00 and 03:00 but exclude the overnight pause', () => {
  for (const [time, active] of [['05:59:00', false], ['06:00:00', true], ['23:45:00', true], ['00:00:00', true], ['02:45:00', true], ['03:00:00', true], ['03:15:00', false], ['04:00:00', false]] as const) {
    assert.equal(!!monitoringWindow(new Date(`2026-10-28T${time}-06:00`)), active, time);
  }
  assert.equal(monitoringWindow(new Date('2026-10-28T13:07:44-06:00'))!.toISOString(), '2026-10-28T19:00:00.000Z');
});

test('store closure cuts every ten minutes keep the same opening, final cutoff and retry grace as brand alerts', () => {
  const first = Date.parse('2026-12-21T06:00:00-06:00');
  const last = Date.parse('2026-12-22T03:00:00-06:00');
  for (const [scope, minutes, count] of [['store', 10, 127], ['brand', 15, 85]] as const) {
    const ends = new Set<number>();
    for (let now = first; now < first + 24 * 3_600_000; now += 60_000) {
      const end = monitoringWindow(new Date(now), scope);
      if (now >= last + 15 * 60_000) {
        assert.equal(end, null);
      } else {
        assert.ok(end);
        ends.add(end.getTime());
      }
    }
    assert.deepEqual([...ends], Array.from({ length: count }, (_, i) => first + i * minutes * 60_000));
    assert.equal(monitoringWindow(new Date(last + 14 * 60_000), scope)?.getTime(), last);
  }
});

test('each tick uses independent store and brand cutoffs and still processes pending closures after evaluation failures', async t => {
  const start = Date.parse('2026-12-21T13:00:00-06:00');
  t.mock.timers.enable({ apis: ['Date'], now: start });
  const prisma = {
    brand: { findMany: async () => [{ applicationId: 'app' }] },
    completionRateOrder: { findMany: async () => [] },
    storeCrClosure: { updateMany: async () => ({ count: 0 }), findMany: async () => [] },
  };
  const stores = new StoreCrService(prisma as never, new ConfigService());
  const service = new CompletionRateService(prisma as never, new ConfigService(), stores);
  const storeEnds: number[] = [], brandEnds: number[] = [];
  t.mock.method(stores, 'evaluate', async (end: Date) => { storeEnds.push(end.getUTCMinutes()); });
  t.mock.method(stores, 'evaluateRecent', async () => undefined);
  t.mock.method(service, 'evaluate', async (end: Date) => {
    brandEnds.push(end.getUTCMinutes());
    if (end.getUTCMinutes() === 15) throw new Error('brand unavailable');
  });
  const pending = t.mock.method(prisma.storeCrClosure, 'findMany');
  const refresh = t.mock.method(prisma.completionRateOrder, 'findMany');
  refresh.mock.mockImplementationOnce(async () => { throw new Error('refresh unavailable'); });
  for (const minute of [9, 10, 15, 20, 30]) {
    t.mock.timers.setTime(start + minute * 60_000);
    await service.tick();
    await service.dispatchClosures();
    await service.refreshCancellations();
    await service.evaluateBrands();
  }
  assert.deepEqual(storeEnds, [0, 10, 10, 20, 30]);
  assert.deepEqual(brandEnds, [0, 0, 15, 15, 30]);
  assert.equal(refresh.mock.callCount(), 5);
  assert.equal(pending.mock.callCount(), 5);
  t.mock.timers.setTime(Date.parse('2026-12-22T03:15:00-06:00'));
  await service.tick();
  await service.dispatchClosures();
  await service.refreshCancellations();
  await service.evaluateBrands();
  assert.equal(storeEnds.length, 5);
  assert.equal(brandEnds.length, 5);
  assert.equal(pending.mock.callCount(), 5);
});

test('CR uses completed plus eligible cancellations, exact threshold and minimum volume', () => {
  assert.deepEqual(evaluateRate(0, 0, 10, 15, 10), { total: 0, completionRate: null, alert: false });
  assert.equal(evaluateRate(3, 6, 10, 15, 10).alert, false);
  assert.equal(evaluateRate(15, 5, 10, 15, 10).alert, true);
  assert.equal(evaluateRate(16, 4, 10, 15, 10).alert, false);
  assert.equal(evaluateRate(2, 1, 10, 15, 4).completionRate, null);
  assert.equal(evaluateRate(15, 5, 20, 15, 10).alert, false);
});

test('only the seven eligible cancellation statuses count, regardless of elapsed time', () => {
  const order = { createdTime: new Date(0), terminalTime: new Date(300_000), status: 901 };
  assert.equal(classifyOrder(order), 'excluded');
  assert.equal(classifyOrder({ ...order, terminalTime: new Date(299_999) }), 'excluded');
  assert.equal(classifyOrder({ ...order, createdTime: null }), 'excluded');
  assert.equal(classifyOrder({ ...order, terminalTime: new Date(3600_000) }), 'excluded');
  assert.equal(classifyOrder({ ...order, status: 999 }), 'excluded');
  for (const status of [902, 921, 922, 923, 961, 971, 981]) assert.equal(classifyOrder({ ...order, status }), 'cancelled');
  for (const status of [160, 600]) assert.equal(classifyOrder({ ...order, status }), 'completed');
  assert.equal(classifyOrder({ ...order, status: 170 }), 'unknown');
});

test('lifecycle parsing retains int64 identifiers and validates application, timestamp and state', () => {
  assert.equal(parseLifecycle(event('deliveryStatus', 160), appId).orderId, orderId);
  assert.equal(parseLifecycle(event('orderCancel'), appId).status, 170);
  assert.throws(() => parseLifecycle(event('deliveryStatus', 160), '999'));
  assert.throws(() => parseLifecycle(event('deliveryStatus', 777), appId));
  assert.throws(() => parseLifecycle({ ...event('orderCancel'), timestamp: 'NaN' }, appId));
});

test('duplicate and out-of-order deliveries keep one order and preserve terminal state', async () => {
  let stored: any = null;
  const tx = { $executeRaw: async () => 1, completionRateOrder: {
    findUnique: async () => stored,
    create: async ({ data }: any) => { stored = { ...data }; },
    update: async ({ data }: any) => { stored = { ...stored, ...data }; },
  } };
  const service = new CompletionRateOrderService({ $transaction: (fn: any) => fn(tx) } as any, config);
  await service.record('app', appId, event('deliveryStatus', 600));
  await service.record('app', appId, event('orderNew', undefined, second - 300));
  await service.record('app', appId, event('deliveryStatus', 130, second - 100));
  await service.record('app', appId, event('deliveryStatus', 600));
  assert.equal(stored.status, 600);
  assert.equal(stored.createdTime.getTime(), (second - 600) * 1000);
  assert.equal(stored.terminalTime.getTime(), second * 1000);
  await assert.rejects(() => service.record('app', appId, { ...event('orderCancel'), app_shop_id: 'other-store' }));
});

test('a generic cancellation is classified from DiDi detail immediately after the webhook is saved', async () => {
  const originalFetch = global.fetch;
  const order: any = { id: 'row', applicationId: 'app', orderId, appShopId: 'store-1', status: 170, createdTime: null };
  const app = { id: 'app', appId, appSecret: encrypt('secret', '42'.repeat(32)) };
  let detailCalls = 0;
  const prisma: any = {
    completionRateOrder: {
      findUnique: async () => order,
      updateMany: async ({ where, data }: any) => {
        assert.equal(where.status, 170);
        Object.assign(order, data);
        return { count: 1 };
      },
    },
    brand: { findFirst: async () => ({ id: 'brand' }) },
  };
  try {
    global.fetch = async input => {
      const url = new URL(String(input));
      if (url.pathname.endsWith('/refresh')) return Response.json({ errno: 0, data: { refresh_token: 'refresh' } });
      if (url.pathname.endsWith('/get')) return Response.json({ errno: 0, data: { auth_token: 'access' } });
      assert.equal(url.pathname, '/v1/order/order/detail');
      assert.equal(url.searchParams.get('order_id'), orderId);
      detailCalls++;
      return Response.json({ errno: 0, data: { status: 921, create_time: second - 600, cancel_time: second } });
    };
    const service = new CompletionRateOrderService(prisma, config);
    assert.equal(await service.resolveAfterWebhook(app, event('orderCancel')), true);
    assert.equal(order.status, 921);
    assert.equal(order.createdTime.toISOString(), new Date((second - 600) * 1000).toISOString());
    assert.equal(detailCalls, 1);
  } finally { global.fetch = originalFetch; }
});

test('an unclassified provider response stays available for the periodic retry', async () => {
  const originalFetch = global.fetch;
  const order: any = { id: 'row', applicationId: 'app', orderId, appShopId: 'store-1', status: 170, createdTime: null };
  const app = { id: 'app', appId, appSecret: encrypt('secret', '42'.repeat(32)) };
  let writes = 0;
  const prisma: any = { completionRateOrder: { findUnique: async () => order, updateMany: async () => { writes++; return { count: 1 }; } },
    brand: { findFirst: async () => ({ id: 'brand' }) } };
  try {
    global.fetch = async input => {
      const path = new URL(String(input)).pathname;
      if (path.endsWith('/refresh')) return Response.json({ errno: 0, data: { refresh_token: 'refresh' } });
      if (path.endsWith('/get')) return Response.json({ errno: 0, data: { auth_token: 'access' } });
      return Response.json({ errno: 0, data: { status: 170 } });
    };
    assert.equal(await new CompletionRateOrderService(prisma, config).resolveAfterWebhook(app, event('orderCancel')), false);
    assert.equal(order.status, 170);
    assert.equal(writes, 0);
  } finally { global.fetch = originalFetch; }
});

test('order detail persists every mapped cancellation and never retries excluded customer cancellations', async () => {
  const originalFetch = global.fetch;
  const app = { id: 'app', appId, appSecret: encrypt('secret', '42'.repeat(32)) };
  try {
    for (const status of CANCELLATION_STATUSES) {
      const order: any = { id: 'row', applicationId: 'app', orderId, appShopId: 'store-1', status: 170, createdTime: null };
      let calls = 0;
      global.fetch = async input => {
        const path = new URL(String(input)).pathname;
        if (path.endsWith('/refresh')) return Response.json({ errno: 0, data: { refresh_token: 'refresh' } });
        if (path.endsWith('/get')) return Response.json({ errno: 0, data: { auth_token: 'access' } });
        calls++;
        return Response.json({ errno: 0, data: { status, cancel_time: second } });
      };
      const prisma: any = { completionRateOrder: { findUnique: async () => order,
        updateMany: async ({ data }: any) => { Object.assign(order, data); return { count: 1 }; } },
        brand: { findFirst: async () => ({ id: 'brand' }) } };
      const service = new CompletionRateOrderService(prisma, config);
      assert.equal(await service.resolveAfterWebhook(app, event('orderCancel')), true);
      assert.equal(order.status, status);
      assert.equal(classifyOrder(order), status === 901 ? 'excluded' : 'cancelled');
      assert.equal(await service.resolveAfterWebhook(app, event('orderCancel')), false);
      assert.equal(calls, 1);
      assert.equal(parseLifecycle(event('deliveryStatus', status), appId).terminalTime?.getTime(), second * 1000);
    }
  } finally { global.fetch = originalFetch; }
});

const dto = { crAlertsEnabled: true, crBaselineCancelRate: 10, crDeviationPoints: 15, crMinOrders: 10 };
test('configuration requires an existing active application webhook and shared D-Chat destination', async () => {
  const actor = { id: 'actor', email: 'editor@example.com' };
  const audits: any[] = [];
  const brandConfigChange = { create: async ({ data }: any) => audits.push(data) };
  const brand: any = { application: null };
  let writes = 0;
  const prisma: any = { brand: { findFirst: async () => brand, update: async () => { writes++; return dto; } } };
  prisma.$transaction = (fn: any) => fn({ brandConfigChange, brand: prisma.brand, $executeRaw: async () => 1 });
  const service = new CompletionRateService(prisma, config);
  await assert.rejects(() => service.update('brand', dto, actor));
  brand.application = { orderWebhookCreatedAt: new Date(), orderWebhookTokenHash: 'hash', deletedAt: null, orderWebhookDisabledAt: new Date() };
  await assert.rejects(() => service.update('brand', dto, actor));
  brand.application.orderWebhookDisabledAt = null;
  await service.update('brand', dto, actor);
  assert.equal(audits[0].section, 'cr');
  assert.equal(writes, 1);
  await assert.rejects(() => new CompletionRateService(prisma, new ConfigService()).update('brand', dto, actor));
  await assert.rejects(() => service.update('brand', { ...dto, crBaselineCancelRate: 90 }, actor));
});

test('monitoring isolates application and brand shops, uses half-open windows and deduplicates runs', async () => {
  const end = new Date('2026-10-28T12:15:00Z');
  const brand = { id: 'brand', brandName: 'Brand', applicationId: 'app', ...dto, shops: [{ appShopId: 'store-1', shopId: '123', name: 'Store' }] };
  const created: any[] = [];
  let queried: any;
  const prisma: any = { brand: { findMany: async () => [brand] }, completionRateOrder: { findMany: async (query: any) => {
    queried = query;
    return Array.from({ length: 10 }, (_, i) => ({ orderId: String(i), appShopId: 'store-1', status: i < 7 ? 600 : 921 }));
  } }, completionRateRun: { findUnique: async () => created[0] ?? null, create: async ({ data }: any) => { created.push(data); } } };
  const service = new CompletionRateService(prisma, config);
  await service.evaluate(end);
  await service.evaluate(end);
  assert.equal(created.length, 1);
  assert.equal(created[0].completionRate, 70);
  assert.equal(created[0].status, 'pending');
  assert.deepEqual(created[0].orderIds, { completed: ['0', '1', '2', '3', '4', '5', '6'], cancelled: ['7', '8', '9'], unknown: [] });
  assert.match(created[0].message, /Store \(store-1\)/);
  assert.equal(queried.where.applicationId, 'app');
  assert.deepEqual(queried.where.OR[0], { appShopId: { in: ['store-1'] } });
  assert.equal(queried.where.terminalTime.gte.toISOString(), '2026-10-28T12:00:00.000Z');
  assert.equal(queried.where.terminalTime.lt, end);
});

test('a cancellation awaiting detail is excluded from the CR denominator', async () => {
  const end = new Date('2026-10-28T12:15:00Z');
  const brand = { id: 'brand', brandName: 'Brand', applicationId: 'app', ...dto,
    shops: [{ appShopId: 'store-1', shopId: '123', name: 'Store' }] };
  const created: any[] = [];
  const orders = [
    ...Array.from({ length: 12 }, (_, i) => ({ orderId: `complete-${i}`, appShopId: 'store-1', status: 600 })),
    ...Array.from({ length: 6 }, (_, i) => ({ orderId: `cancel-${i}`, appShopId: 'store-1', status: 921 })),
    { orderId: 'pending-detail', appShopId: 'store-1', status: 170 },
    { orderId: 'excluded-customer', appShopId: 'store-1', status: 901, createdTime: new Date(0), terminalTime: new Date(3600_000) },
  ];
  const prisma: any = { brand: { findMany: async () => [brand] }, completionRateOrder: { findMany: async () => orders },
    completionRateRun: { findUnique: async () => null, create: async ({ data }: any) => { created.push(data); } } };
  await new CompletionRateService(prisma, config).evaluate(end);
  assert.equal(created[0].completed, 12);
  assert.equal(created[0].cancelled, 6);
  assert.equal(created[0].unknown, 1);
  assert.equal(created[0].completionRate, 66.67);
  assert.equal(created[0].status, 'pending', 'classified orders already exceed the alert threshold');
  assert.match(created[0].message, /Pendientes fuera del cálculo: 1/);
  assert.deepEqual(created[0].orderIds.unknown, ['pending-detail']);
  assert.equal(created[0].orderIds.completed.length, 12);
  assert.equal(created[0].orderIds.cancelled.length, 6);
  assert.ok(!JSON.stringify(created[0].orderIds).includes('excluded-customer'));
});

test('D-Chat deliveries are claimed before sending and failures remain retryable', async () => {
  const originalFetch = global.fetch;
  let messages = 0;
  const updates: any[] = [];
  const run: any = { id: 'run', status: 'pending', attempts: 0, message: 'Alert' };
  const prisma: any = { completionRateRun: {
    findMany: async () => [run],
    updateMany: async ({ where, data }: any) => {
      if (!where.id) return { count: 0 };
      if (run.status !== where.status || run.attempts !== where.attempts) return { count: 0 };
      run.status = data.status; run.attempts++; return { count: 1 };
    },
    update: async ({ data }: any) => { updates.push(data); Object.assign(run, data); },
  } };
  try {
    global.fetch = async (_url, options) => {
      assert.equal(run.status, 'sending');
      assert.deepEqual(JSON.parse(String(options?.body)), { text: 'Alert' });
      messages++; return new Response('', { status: messages === 1 ? 503 : 200 });
    };
    const service = new CompletionRateService(prisma, config);
    await service.deliver();
    assert.equal(updates[0].status, 'failed');
    await service.deliver();
    assert.equal(updates[1].status, 'sent');
    assert.equal(messages, 2);
  } finally { global.fetch = originalFetch; }
});

test('status changes and cancellations are copied intact and still feed CR without confirmation', async () => {
  const captured: any[] = [];
  const copies: any[] = [];
  const published: string[] = [];
  const prisma: any = { application: { findFirst: async () => ({ id: 'app', appId }) }, didiOrderWebhookRequest: {
    create: async () => ({ id: 'request' }), update: async () => ({}),
  } };
  const service = new DidiOrderWebhooksService(prisma, config, undefined, {
    persist: async (input: any) => { copies.push(input); return String(copies.length); },
    publish: (id: string) => { published.push(id); },
  } as any, {
    record: async (...args: any[]) => { captured.push(args); }, resolveAfterWebhook: async () => false,
  } as any);
  const events = [event('deliveryStatus', 120), event('deliveryStatus', 140), event('orderCancel')];
  for (const value of events) {
    const raw = Buffer.from(JSON.stringify(value));
    assert.deepEqual(await service.receive('A'.repeat(43), raw), { errno: 0, errmsg: 'ok' });
    assert.equal(copies.at(-1).rawBody, raw);
    assert.equal(copies.at(-1).orderId, orderId);
    assert.equal(copies.at(-1).eventType, value.type);
    assert.equal(captured.at(-1)[0], 'app');
    assert.equal(captured.at(-1)[2].type, value.type);
  }
  assert.deepEqual(published, ['1', '2', '3']);
});

test('a temporary forwarding failure does not prevent recording a status locally', async () => {
  let recorded = false;
  const prisma: any = {
    application: { findFirst: async () => ({ id: 'app', appId }) },
    didiOrderWebhookRequest: { create: async () => ({ id: 'request' }), update: async () => ({}) },
  };
  const service = new DidiOrderWebhooksService(prisma, config, undefined,
    { persist: async () => { throw new Error('write failed'); } } as any,
    { record: async () => { recorded = true; } } as any);
  await assert.rejects(service.receive('A'.repeat(43), Buffer.from(JSON.stringify(event('deliveryStatus', 600)))),
    /forwarding could not be persisted/);
  assert.equal(recorded, true);
});

test('a cancellation webhook acknowledges the saved event even if immediate detail lookup fails', async () => {
  let recorded = false, detailRequested = false;
  const prisma: any = { application: { findFirst: async () => ({ id: 'app', appId, appSecret: 'encrypted' }) }, didiOrderWebhookRequest: {
    create: async () => ({ id: 'request' }), update: async () => ({}),
  } };
  const service = new DidiOrderWebhooksService(prisma, config, undefined, undefined,
    { record: async () => { recorded = true; }, resolveAfterWebhook: async () => {
      assert.equal(recorded, true);
      detailRequested = true;
      throw new Error('DiDi temporarily unavailable');
    } } as any);
  assert.deepEqual(await service.receive('A'.repeat(43), Buffer.from(JSON.stringify(event('orderCancel')))), { errno: 0, errmsg: 'ok' });
  assert.equal(detailRequested, true);
});
