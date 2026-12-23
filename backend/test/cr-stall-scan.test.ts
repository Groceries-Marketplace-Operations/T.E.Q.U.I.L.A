import { strict as assert } from 'node:assert';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { Prisma, PrismaClient } from '@prisma/client';
import { recheckStall, stallCandidates, StallProof } from '../src/integrations/cr-stall-closure';
import { defaultStallSettings, saveStallSettings } from '../src/integrations/cr-stall-settings';

const url = process.env.CR_STALL_TEST_DATABASE_URL;
test('PostgreSQL scans and rechecks only inactive orders in the configured store and operational day', {
  skip: url ? false : 'Set CR_STALL_TEST_DATABASE_URL to a disposable local cr_stall_test PostgreSQL database',
}, async t => {
  const target = new URL(url!);
  assert.ok(['localhost', '127.0.0.1'].includes(target.hostname));
  assert.equal(target.pathname, '/cr_stall_test');
  assert.ok(!target.searchParams.has('host'));
  const db = new PrismaClient({ datasources: { db: { url } } });
  t.after(() => db.$disconnect());
  const now = new Date('2026-12-22T18:00:00Z');
  const start = new Date('2026-12-22T10:00:00Z');
  const cutoff = new Date(+now - 60 * 60_000);
  const old = new Date(+cutoff - 1);
  const rollback = new Error('Roll back synthetic fixtures');
  await assert.rejects(db.$transaction(async tx => {
    const app = await tx.application.create({ data: { appId: randomUUID(), appName: 'Synthetic',
      country: 'MX', appSecret: 'unused', orderWebhookTokenHash: randomUUID(), orderWebhookCreatedAt: start } });
    const brand = await tx.brand.create({ data: { brandId: randomUUID(), brandName: 'Fixture',
      country: 'MX', kaType: 'KA', applicationId: app.id, crAutoClosureEnabled: true } });
    const shop = await tx.shop.create({ data: { shopId: '6100000000000000001', appShopId: '007', brandId: brand.id } });
    const other = await tx.brand.create({ data: { brandId: randomUUID(), brandName: 'Shared app',
      country: 'CO', kaType: 'KA', applicationId: app.id, crAutoClosureEnabled: true } });
    const sibling = await tx.shop.create({ data: { shopId: '6100000000000000002', appShopId: shop.appShopId, brandId: other.id } });
    const row = (i: number, status = 100, delta: Partial<Prisma.CompletionRateOrderCreateManyInput> = {}) => ({
      orderId: String(6200000000000000000n + BigInt(i)), applicationId: app.id,
      appShopId: shop.appShopId, didiShopId: shop.shopId, status, createdTime: start, eventTime: old, ...delta,
    });
    const valid = [row(1, 100, { eventTime: start }), row(2, 120), row(3, 200)];
    const outside = [
      row(4, 130, { eventTime: cutoff }), row(5, 180, { createdTime: cutoff, eventTime: cutoff }),
      row(6, 100, { createdTime: new Date(+start - 1) }), row(7, 100, { eventTime: new Date(+start - 1) }),
      row(8, 100, { terminalTime: old }), row(9, 120, { didiShopId: null }), row(10, 120, { appShopId: '7' }),
      row(11, 120, { applicationId: randomUUID() }), row(12, 100, { createdTime: null }),
      ...[140, 150, 160, 170, 400, 500, 600, 922].map(status => row(status, status)),
    ];
    const colombia = row(13, 180, { didiShopId: sibling.shopId, createdTime: new Date(+start - 1),
      eventTime: new Date(+now - 5 * 60_000 - 1) });
    await tx.completionRateOrder.createMany({ data: [...valid, ...outside, colombia] });
    const repeated = await tx.completionRateOrder.createMany({ data: valid, skipDuplicates: true });
    assert.equal(repeated.count, 0);
    // Shopper mode, disabled auto-acceptance and no orderNew row must all be
    // evaluated from the lifecycle, without inflating counts for retries.
    await tx.didiOrderWebhookEvent.createMany({ data: [
      { applicationId: app.id, orderId: valid[0].orderId, type: 'orderNew', appShopId: shop.appShopId,
        attempts: 3, status: 'failed', remoteErrno: 12011 },
      { applicationId: app.id, orderId: valid[1].orderId, type: 'orderNew', appShopId: shop.appShopId,
        status: 'acceptance_skipped' },
    ] });
    const scan = () => stallCandidates(tx, now);
    const mx = (await scan())[0];
    assert.deepEqual(mx, { brandId: brand.id, applicationId: app.id, shopId: shop.id, appShopId: shop.appShopId,
      stallShopId: shop.shopId, stallMinutes: 60, stallMinimum: 3, operationalStart: start,
      stalled: valid.map(item => item.orderId) });
    assert.deepEqual(await scan(), [mx]);
    assert.deepEqual(await stallCandidates(tx, new Date(+start + 60 * 60_000)), []);
    await saveStallSettings(tx, other, defaultStallSettings(other), { crStallMinOrders: 1, crStallMinutes: 5 });
    const [first, second] = await scan();
    assert.deepEqual(first, mx);
    assert.deepEqual(second.stalled, [colombia.orderId]);
    assert.equal(second.shopId, sibling.id);
    assert.equal(second.operationalStart.toISOString(), '2026-12-22T09:00:00.000Z');
    await saveStallSettings(tx, other, defaultStallSettings(other), { crStallClosureEnabled: false });
    assert.deepEqual(await scan(), [mx]);
    await tx.brand.update({ where: { id: brand.id }, data: { crAutoClosureEnabled: false } });
    assert.deepEqual(await scan(), []);
    await tx.brand.update({ where: { id: brand.id }, data: { crAutoClosureEnabled: true } });
    await tx.application.update({ where: { id: app.id }, data: { orderWebhookDisabledAt: now } });
    assert.deepEqual(await scan(), []);
    await tx.application.update({ where: { id: app.id }, data: { orderWebhookDisabledAt: null, orderWebhookTokenHash: null } });
    assert.deepEqual(await scan(), []);
    await tx.application.update({ where: { id: app.id }, data: { orderWebhookTokenHash: app.orderWebhookTokenHash } });
    await tx.brand.update({ where: { id: brand.id }, data: { deletedAt: now } });
    assert.deepEqual(await scan(), []);
    await tx.brand.update({ where: { id: brand.id }, data: { deletedAt: null } });
    await tx.shop.update({ where: { id: shop.id }, data: { deletedAt: now } });
    assert.deepEqual(await scan(), []);
    await tx.shop.update({ where: { id: shop.id }, data: { deletedAt: null } });
    const closure = await tx.storeCrClosure.create({ data: { shopId: shop.id, brandId: brand.id, brandName: brand.brandName,
      appShopId: shop.appShopId, shopName: 'Test', applicationId: app.id, operationalStart: start, blockedUntil: new Date(+start + 86400_000),
      evaluatedAt: now, completionRate: 0, completed: 0, cancelled: 0, threshold: 50, minOrders: 3 } });
    for (const status of ['pending', 'unknown', 'failed', 'closed']) {
      await tx.storeCrClosure.update({ where: { id: closure.id }, data: { status } });
      assert.deepEqual(await scan(), []);
    }
    await tx.storeCrClosure.update({ where: { id: closure.id }, data: { status: 'suppressed' } });
    assert.deepEqual(await scan(), [mx]);

    const clock = t.mock.method(Date, 'now', () => +now);
    try {
      const proof: StallProof = { checkedAt: +now, evidence: mx, remoteStatus: new Map(mx.stalled.map(id => [id, 200])) };
      assert.deepEqual((await recheckStall(tx, proof, mx))?.stalled.sort(), mx.stalled);
      assert.equal(await recheckStall(tx, { ...proof, remoteStatus: new Map(mx.stalled.map(id => [id, 130])) }, mx), null);
      assert.equal(await recheckStall(tx, { ...proof, checkedAt: +now - 40_001 }, mx), null);
      assert.equal(await recheckStall(tx, proof, { ...mx, appShopId: '7' }), null);
      const duplicate = { ...proof, evidence: { ...mx, stalled: [mx.stalled[0], mx.stalled[0], mx.stalled[1]] } };
      assert.equal(await recheckStall(tx, duplicate, mx), null);
      assert.equal(await recheckStall(tx, proof, { ...mx, applicationId: randomUUID() }), null);
      const where = { applicationId_orderId: { applicationId: app.id, orderId: valid[1].orderId } };
      for (const change of [{ status: 140 }, { terminalTime: now }, { eventTime: cutoff }, { didiShopId: sibling.shopId }]) {
        await tx.completionRateOrder.update({ where, data: change });
        assert.equal(await recheckStall(tx, proof, mx), null);
        await tx.completionRateOrder.update({ where, data: { status: 120, terminalTime: null, eventTime: old, didiShopId: shop.shopId } });
      }
    } finally { clock.mock.restore(); }

    // Observe the actual production query plan without assuming that every
    // PostgreSQL version or installation chooses the same index strategy.
    await tx.$executeRaw`
      INSERT INTO completion_rate_order (id, application_id, order_id, status, event_time, terminal_time, updated_at)
      SELECT gen_random_uuid(), ${app.id}::uuid, 'done-' || n, 600, now(), now(), now()
      FROM generate_series(1, 50000) n`;
    await tx.$executeRaw`ANALYZE completion_rate_order`;
    const measured = new Proxy(tx, { get(client, prop) {
      if (prop !== '$queryRaw') return Reflect.get(client, prop);
      return async (strings: TemplateStringsArray, ...args: Prisma.Sql[]) => {
        const query = Prisma.sql(strings, ...args);
        const plan = await tx.$queryRaw<{ 'QUERY PLAN': string }[]>(Prisma.sql`EXPLAIN (ANALYZE, BUFFERS) ${query}`);
        t.diagnostic(plan.map(line => line['QUERY PLAN'].trim()).filter(line =>
          line.includes('completion_rate_order') || line.startsWith('Execution Time:')).join(' / '));
        return tx.$queryRaw(query);
      };
    } });
    assert.deepEqual(await stallCandidates(measured, now), [mx]);
    throw rollback;
  }, { timeout: 30_000 }), error => error === rollback);
});
