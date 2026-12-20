import { strict as assert } from 'node:assert';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { PrismaClient } from '@prisma/client';
import { StockControlItemService } from '../src/file-integrations/stock-control-item.service';

const conditions = [{ operator: 'gt' as const, value: 2, setTo: 0 }];
const input = { appShopIds: ['00011'], upcs: ['000123'], conditions };
const sorianaId = randomUUID(), woolworthId = randomUUID();
const sorianaShop = '5764608172506285738', delSolShop = '5764608172506285739';

test('stock validation uses the selected account, retaining leading UPC zeros and exact long IDs', async () => {
  const db = {
    sftpApplication: { findFirst: async ({ where }: any) => {
      assert.equal(where.id, woolworthId);
      return { id: woolworthId, name: 'Woolworth', brandLinks: [{ brandId: 'del-sol' }] };
    } },
    brand: { findMany: async () => [{ id: 'del-sol', brandName: 'Del Sol' }] },
    shop: { findMany: async () => [{ shopId: delSolShop, appShopId: '000' + delSolShop }] },
    stockControlItemRule: { findMany: async ({ where }: any) => {
      assert.equal(where.sftpApplicationId, woolworthId);
      assert.deepEqual(where.appShopId.in, [delSolShop]);
      return [{ appShopId: delSolShop, upc: '000123', active: true }];
    } },
  };
  const service = new StockControlItemService(db as never, {} as never);
  const result = await service.check({ ...input, appShopIds: [delSolShop] }, undefined, woolworthId);
  assert.equal(result.conflictCount, 1);
  await assert.rejects(service.check(input, undefined, woolworthId), /no pertenecen/);
  await assert.rejects(service.check({ ...input, appShopIds: ['11', '011'] }, undefined, woolworthId), /no repetirse/);
  await assert.rejects(service.check(input, undefined, ''), /SFTP/);
});

// Use an empty, local PostgreSQL database initialized with prisma db push.
const url = process.env.STOCK_TEST_DATABASE_URL;
test('PostgreSQL isolates rules, engines, execution locks and file history across SFTP accounts', {
  skip: url ? false : 'Set STOCK_TEST_DATABASE_URL to a disposable local stock_test database',
}, async t => {
  const target = new URL(url!);
  assert.ok(['127.0.0.1', 'localhost'].includes(target.hostname) && target.pathname === '/stock_test');
  const db = new PrismaClient({ datasources: { db: { url } } });
  const actor = randomUUID(), soriana = randomUUID(), cityClub = randomUUID(), delSol = randomUUID();
  const brandIds = [soriana, cityClub, delSol];
  const accounts = { in: [sorianaId, woolworthId] };
  t.after(async () => {
    try {
      await db.$transaction([
        db.fileIntegrationRule.deleteMany({ where: { sftpApplicationId: accounts } }),
        db.stockControlItemRule.deleteMany({ where: { sftpApplicationId: accounts } }),
        db.sftpApplication.deleteMany({ where: { id: accounts } }),
        db.shop.deleteMany({ where: { brandId: { in: brandIds } } }),
        db.brand.deleteMany({ where: { id: { in: brandIds } } }),
        db.account.deleteMany({ where: { id: actor } }),
      ]);
    } finally {
      await db.$disconnect();
    }
  });
  assert.equal(await db.sftpApplication.count(), 0);
  await db.account.create({ data: { id: actor, email: 'stock@example.invalid', name: 'Tester', roles: ['admin'] } });
  await db.brand.createMany({ data: [
    { id: soriana, brandName: 'Soriana', brandId: '5764608096463949605', country: 'MX', kaType: 'KA' },
    { id: cityClub, brandName: 'City Club', brandId: '5764609635962260411', country: 'MX', kaType: 'KA' },
    { id: delSol, brandName: 'Del Sol', brandId: '3', country: 'MX', kaType: 'KA' },
  ] });
  await db.shop.createMany({ data: [
    { brandId: soriana, name: 'Miyana', appShopId: '11', shopId: sorianaShop },
    { brandId: cityClub, name: 'City Club', appShopId: '12', shopId: '2' },
    { brandId: delSol, name: 'Centro', appShopId: '0011', shopId: delSolShop },
  ] });
  const sftp = { host: 'example.invalid', username: 'test', password: 'test', stockControlEnabled: true, stockLayoutVerifiedAt: new Date() };
  await db.sftpApplication.create({ data: { ...sftp, id: sorianaId, name: 'Soriana' } });
  await db.sftpApplication.create({ data: { ...sftp, id: woolworthId, name: 'Woolworth',
    brandLinks: { create: [{ brandId: delSol }] } } });
  const service = new StockControlItemService(db as never, { get: () => 'true' } as never);
  const legacy = await service.create({ ...input, appShopIds: ['11', '12'] }, actor);
  assert.equal(legacy.sftpApplicationId, sorianaId);
  assert.equal((await service.check(input, undefined, woolworthId)).valid, true);
  assert.equal((await service.engine(woolworthId)).id, null);
  await assert.rejects(service.create({ ...input, appShopIds: ['12'] }, actor, woolworthId), /no pertenecen/);
  await assert.rejects(service.createBulk({ upcs: input.upcs, conditions, shopIds: [sorianaShop] }, actor, woolworthId), /No se encontraron/);
  const bulk = { shopIds: [delSolShop], upcs: input.upcs, conditions };
  assert.equal((await service.createBulk(bulk, actor, woolworthId)).created, 1);
  assert.equal((await service.createBulk(bulk, actor, woolworthId)).skippedExisting, 1);
  const list = await service.list(1, 'Centro', 'active', woolworthId);
  assert.equal(list.totalProducts, 1);
  assert.equal((await service.list()).totalProducts, 2);
  assert.equal((await service.list(1, 'Miyana', 'all', woolworthId)).total, 0);
  assert.deepEqual(list.data[0].upcs, ['000123']);
  assert.deepEqual(list.data[0].appShopIds, ['11']);
  const localId = list.data[0].id;
  await assert.rejects(service.get(legacy.id, woolworthId), /not found/);
  await assert.rejects(service.update(legacy.id, input, actor, woolworthId), /not found/);
  await assert.rejects(service.remove(localId, actor, sorianaId), /not found/);
  await assert.rejects(service.create(input, actor, woolworthId), /otra regla/);

  const engineA = await service.engine(), engineB = await service.engine(woolworthId);
  assert.ok(engineA.id && engineB.id && engineA.id !== engineB.id);
  assert.equal(engineB.enabled, false);
  assert.equal(engineB.intervalMinutes, 45);
  await service.configureEngine({ enabled: true, runTimes: ['08:00'] }, actor, woolworthId);
  assert.deepEqual((await service.engine(woolworthId)).runTimes, ['08:00']);
  assert.equal((await service.engine()).enabled, false);
  await db.fileIntegrationExecution.create({ data: { ruleId: engineA.id, status: 'running' } });
  const file = { fileName: 'preciosdidi_11.csv', sourceModifiedAt: new Date(), status: 'done', stockFingerprint: 'saved' };
  await db.fileIntegrationFileState.createMany({ data: [{ ...file, ruleId: engineA.id }, { ...file, ruleId: engineB.id }] });
  await assert.rejects(service.remove(legacy.id, actor), /detén la ejecución/);
  await service.update(localId, { ...input, upcs: ['*'] }, actor, woolworthId);
  const fileA = await db.fileIntegrationFileState.findFirstOrThrow({ where: { ruleId: engineA.id } });
  const fileB = await db.fileIntegrationFileState.findFirstOrThrow({ where: { ruleId: engineB.id } });
  assert.equal(fileA.stockFingerprint, 'saved');
  assert.equal(fileB.stockFingerprint, null);
  assert.equal((await service.check(input, undefined, woolworthId)).warningCount, 1);
  assert.equal((await service.check(input)).conflictCount, 1);
  const engine = await db.fileIntegrationRule.findUniqueOrThrow({ where: { id: engineB.id } });
  assert.equal(engine.filePattern, 'preciosdidi*');
  assert.deepEqual((engine.stockTargets as { upc: string; appShopId: string }[]).map(({ upc, appShopId }) => [upc, appShopId]), [['*', '11']]);
  await service.remove(localId, actor, woolworthId);
  assert.equal((await service.engine(woolworthId)).enabled, false);
  assert.equal((await service.createBulk(bulk, actor, woolworthId)).restored, 1);
  assert.equal((await service.get(legacy.id)).targetCount, 2);
});
