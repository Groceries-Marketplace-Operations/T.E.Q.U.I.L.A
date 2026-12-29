import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { randomUUID } from 'node:crypto';
import { PrismaClient } from '@prisma/client';
import { AutoTurnOffShopProcessor } from '../src/integrations/auto-turn-off-shop.processor';

const url = process.env.CATALOG_TEST_DATABASE_URL;
test('PostgreSQL merges stock batches without changing source or other shops', {
  skip: url ? false : 'Set CATALOG_TEST_DATABASE_URL for the stock persistence test',
}, async t => {
  const db = new PrismaClient({ datasources: { db: { url } } });
  t.after(() => db.$disconnect());
  const rollback = new Error('Rollback fixture');
  await assert.rejects(db.$transaction(async tx => {
    const processor = new AutoTurnOffShopProcessor(tx as never, null!, null!, null!, null!);
    const { id: brandId } = await tx.brand.create({
      data: { brandId: randomUUID(), brandName: 'Test', country: 'MX', kaType: 'KA' },
    });
    const shopId = randomUUID();
    const other = randomUUID();
    const candidates = Array.from({ length: 202 }, (_, index) => ({
      appItemId: '5764608912345678' + index, upc: '000' + index, name: "L'orégano " + index,
    }));
    const existing = {
      brandId, ...candidates[0], name: 'Previous', available: false, lastError: 'Missing', source: 'menu',
    };
    await tx.brandShopItem.createMany({ data: [{ ...existing, shopId }, { ...existing, shopId: other }] });
    const persist = () => processor['persistShopItemKnowledge'](brandId, shopId, candidates, {
      success: false, itemsSucceeded: 201, itemsFailed: 1,
      successfulItems: candidates.slice(0, 201).map(({ appItemId }, i) =>
        ({ appItemId, confirmation: i === 200 ? 'accepted' : 'confirmed' })),
      failedItems: [{ appItemId: candidates[201].appItemId, reason: 'app item id not found' }],
    });
    await persist();
    await persist();
    const rows = await tx.brandShopItem.findMany({ where: { brandId, shopId } });
    assert.equal(rows.length, 201);
    const saved = rows.find(r => r.appItemId === candidates[0].appItemId)!;
    assert.equal(saved.source, 'menu');
    assert.equal(saved.available, true);
    assert.equal(saved.name, candidates[0].name);
    assert.equal(saved.lastError, null);
    assert.equal(rows.some(r => r.upc === candidates[200].upc), false);
    const missing = rows.find(r => r.appItemId === candidates[201].appItemId)!;
    assert.equal(missing.available, false);
    assert.equal(missing.source, 'stock_probe');
    assert.equal(missing.lastError, 'app item id not found');
    assert.equal((await tx.brandShopItem.findFirstOrThrow({ where: { brandId, shopId: other } })).name, 'Previous');
    throw rollback;
  }), rollback);
});
