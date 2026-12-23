// Run on a fresh disposable localhost PostgreSQL database named bind_registration_test
// after prisma db push. The provider is stubbed and no live credentials are used.
import { strict as assert } from 'node:assert';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { AccountRole, PrismaClient } from '@prisma/client';
import { encrypt } from '../src/common/crypto.util';
import { DidiStoreBindingCoordinator } from '../src/file-integrations/didi-store-binding-coordinator.service';
import { DidiStoreBindingExecutionProcessor } from '../src/file-integrations/didi-store-binding-execution.processor';
import { DidiStoreBindingExecutionsService } from '../src/file-integrations/didi-store-binding-executions.service';
import { DidiStoreBindingsService } from '../src/file-integrations/didi-store-bindings.service';
import { exactConfirmation } from '../src/file-integrations/didi-store-bindings.util';

test('register and bind atomically, protect existing shops and track only confirmed additions', async t => {
  const url = new URL(process.env.BIND_REGISTRATION_TEST_DATABASE_URL!);
  assert.equal(url.hostname, '127.0.0.1');
  assert.equal(url.pathname, '/bind_registration_test');
  const db = new PrismaClient({ datasourceUrl: url.toString() });
  t.after(() => db.$disconnect());
  const key = '11'.repeat(32);
  const actor = await db.account.create({ data: { roles: ['super_admin'], name: 'Test', email: 'test@example.invalid' } });
  const app = await db.application.create({ data: {
    appId: '5764607654490537999', appName: 'MX_P_Example', country: 'MX',
    appSecret: encrypt('synthetic', key), didiBindingEnvironment: 'PRODUCTION',
  } });
  const brand = (num: number, country: 'CO' | 'MX' = 'MX') => db.brand.create({
    data: { applicationId: app.id, country, brandId: String(num), brandName: 'Brand ' + num, kaType: 'KA' },
  });
  const a = await brand(1), b = await brand(2), co = await brand(3, 'CO');
  const shop = (n: number) => ({ shopId: '576460765449053700' + n, appShopId: '00' + n });
  await db.shop.createMany({ data: [
    { ...shop(1), brandId: a.id, status: 'online' },
    { ...shop(2), brandId: b.id },
    { ...shop(3), brandId: a.id, deletedAt: new Date() },
  ] });
  const coordinator = new DidiStoreBindingCoordinator();
  const bindings = new DidiStoreBindingsService(db as never, {
    getOrThrow: () => key,
    get: (name: string, fallback: string) => name.endsWith('PRODUCTION_BIND_ENABLED') ? 'true' : fallback,
  } as never, coordinator);
  let queued = 0;
  const executions = new DidiStoreBindingExecutionsService(
    db as never, bindings, coordinator, { add: async () => ++queued } as never,
  );
  const processor = new DidiStoreBindingExecutionProcessor(db as never, bindings, executions);
  let posts = 0;
  const provider = (n: number) => ({ shop_id: shop(n).shopId, app_shop_id: shop(n).appShopId });
  t.mock.method(globalThis, 'fetch', async () => {
    posts++;
    return new Response(JSON.stringify({
      errno: 0, success_list: [provider(1), provider(4)], failure_list: [{ ...provider(5), reason: 'rejected' }],
    }));
  });
  const query = { applicationId: app.id, pageNo: 1, pageSize: 100 };
  const catalog = await bindings.listLocalStores(query, actor.roles, true, true);
  assert.deepEqual(catalog.registrationBrands?.map(r => r.id), [a.id, b.id]);
  assert.equal((await bindings.listLocalStores(query, [AccountRole.admin], true, true)).registrationBrands, undefined);
  const request = (...shops: ReturnType<typeof shop>[]) => ({
    applicationId: app.id, action: 'bind' as const, idempotencyKey: randomUUID(),
    productionAcknowledged: true, reason: 'test registration', registrationBrandId: a.id, shops,
    confirmation: exactConfirmation('bind', shops, 'production', app.appId) + ' MARCA ' + a.brandId,
  });
  const create = (dto: ReturnType<typeof request>) => executions.create(dto, actor.id, actor.roles);
  const dto = request(shop(1), shop(4), shop(5), shop(6));
  await assert.rejects(create({ ...dto, registrationBrandId: co.id }), /mismo país/);
  await assert.rejects(create({ ...dto, registrationBrandId: b.id }), /Confirmation/);
  await assert.rejects(executions.create(dto, actor.id, [AccountRole.admin]), /super_admin/);
  await assert.rejects(executions.create({ ...dto, action: 'unbind', shops: [{ ...shop(1), remotePageNo: 1 }] },
    actor.id, actor.roles), /solo se permite/);
  await assert.rejects(create(request(shop(4), shop(2))), /marca y aplicación/);
  await assert.rejects(create(request(shop(4), shop(3))), /soft-deleted/);
  await assert.rejects(create(request(shop(4), { ...shop(1), appShopId: '999' })), /mismatch/);
  await assert.rejects(create(request(shop(4), { ...shop(7), appShopId: '002' })), /multiple active/);
  assert.equal(await db.shop.count(), 3);
  assert.equal(await db.didiStoreBindingExecution.count(), 0);
  assert.equal(queued, 0);
  const { execution } = await create(dto);
  assert.equal((await create(dto)).execution.id, execution.id);
  assert.equal(queued, 1);
  assert.equal(await db.shop.count(), 6);
  assert.equal(await db.shop.count({ where: { createdById: actor.id, status: 'lead' } }), 3);
  const registration = await executions.registrationForBind(execution.id, app.id);
  assert.deepEqual(registration?.createdOrdinals, new Set([2, 3, 4]));
  await processor.process({ data: { executionId: execution.id } } as never);
  const state = await db.shop.findMany({ orderBy: { shopId: 'asc' } });
  assert.deepEqual(state.map(s => s.status), ['online', 'lead', 'lead', 'integrated', 'lead', 'lead']);
  assert.equal(state[2].deletedAt instanceof Date, true);
  const result = await db.didiStoreBindingExecution.findUniqueOrThrow({ where: { id: execution.id } });
  assert.deepEqual([result.successfulShops, result.failedShops, result.unconfirmedShops], [2, 1, 1]);
  // Reassignment between queueing and submission must prevent a provider call.
  const next = await create(request(shop(7)));
  await db.shop.update({ where: { shopId: shop(7).shopId }, data: { brandId: b.id } });
  await processor.process({ data: { executionId: next.execution.id } } as never);
  assert.equal(posts, 1);
  const stopped = await db.didiStoreBindingExecution.findUniqueOrThrow({ where: { id: next.execution.id } });
  assert.equal(stopped.failedShops, 1);
  const ordinary = (n: number) => ({
    ...request(shop(n)), registrationBrandId: undefined,
    confirmation: exactConfirmation('bind', [shop(n)], 'production', app.appId),
  });
  await assert.rejects(executions.create(ordinary(8), actor.id, actor.roles), /no local mapping/);
  const previous = await executions.create(ordinary(1), actor.id, actor.roles);
  assert.equal(await executions.registrationForBind(previous.execution.id, app.id), undefined);
  await processor.process({ data: { executionId: previous.execution.id } } as never);
  assert.equal(posts, 2);
  assert.equal((await db.shop.findUniqueOrThrow({ where: { shopId: shop(1).shopId } })).status, 'online');
});
