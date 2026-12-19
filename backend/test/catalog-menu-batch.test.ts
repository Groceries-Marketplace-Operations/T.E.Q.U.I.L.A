import { strict as assert } from 'node:assert';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { PrismaClient } from '@prisma/client';
import { CatalogMenuItem, CatalogSyncService } from '../src/catalog/catalog-sync.service';

function fixture() {
  const shop = { id: randomUUID(), brandId: randomUUID(), shopId: '5764608133456789012', city: null };
  const batches: CatalogMenuItem[][] = [];
  const steps: string[] = [];
  const db = {
    shop: {
      findUnique: async () => shop,
      update: async () => { steps.push('done'); },
    },
    brandShopItem: { deleteMany: async () => { steps.push('cleanup'); } },
    $executeRaw: async (sql: TemplateStringsArray, ...args: unknown[]) => {
      const statement = sql.join('?');
      assert.match(statement, /INSERT INTO brand_item\s/);
      assert.match(statement, /INSERT INTO brand_shop_item\s/);
      assert.ok(!statement.includes(shop.shopId));
      assert.deepEqual(args.slice(0, 3), [shop.brandId, shop.shopId, null]);
      assert.ok(args[3] instanceof Date);
      batches.push(JSON.parse(args[4] as string));
      steps.push('batch');
    },
  };
  const sync = new CatalogSyncService(db as never, {} as never);
  return { sync, batches, steps, shop };
}

const items = Array.from({ length: 201 }, (_, i) => ({ app_item_id: String(i), name: 'Item ' + i }));

test('a single parameterized write per 100 unique menu items, including duplicates across batches', async () => {
  const { sync, shop, batches, steps } = fixture();
  const count = await sync.replaceShopMenu(shop.id, [
    { app_item_id: '0', head_img: 'http://example.com/first.jpg' },
    ...items,
    { app_item_id: ' 0 ', name: "O'Hara", upc: '00005' },
    { name: 'No ID' },
  ]);
  assert.equal(count, 201);
  assert.deepEqual(batches.map(rows => rows.length), [100, 100, 1]);
  assert.deepEqual(batches[0][0], {
    appItemId: '0', name: "O'Hara", upc: '00005', imageUrl: 'https://example.com/first.jpg',
  });
  assert.deepEqual(steps, ['batch', 'batch', 'batch', 'cleanup', 'done']);
});

test('cancellation between batches skips remaining writes, stale item cleanup and completion', async () => {
  const { sync, shop, batches, steps } = fixture();
  await assert.rejects(sync.replaceShopMenu(shop.id, items, () => {
    if (batches.length === 1) throw new Error('Cancelled');
  }), /Cancelled/);
  assert.deepEqual(steps, ['batch']);
});

const url = process.env.CATALOG_TEST_DATABASE_URL;
test('PostgreSQL updates both catalogs and only removes stale items for the selected shop', {
  skip: url ? false : 'Set CATALOG_TEST_DATABASE_URL for the PostgreSQL menu test',
}, async t => {
  const db = new PrismaClient({ datasources: { db: { url } } });
  t.after(() => db.$disconnect());
  const rollback = new Error('Roll back test data');
  await assert.rejects(db.$transaction(async tx => {
    const sync = new CatalogSyncService(tx as never, {} as never);
    const brand = await tx.brand.create({
      data: { brandId: randomUUID(), brandName: 'Test', country: 'MX', kaType: 'KA' },
    });
    const brandId = brand.id;
    const shop = await tx.shop.create({
      data: { brandId, shopId: randomUUID(), appShopId: '01' },
    });
    const other = await tx.shop.create({
      data: { brandId, shopId: randomUUID(), appShopId: '02', city: 'León' },
    });
    const appItemId = '5764608133456789012';
    const first = { app_item_id: appItemId, name: 'First', upc: '001', head_img: 'http://example.com/i.png' };
    await sync.replaceShopMenu(other.id, [first]);
    const original = await tx.brandItem.findFirstOrThrow({ where: { brandId } });
    const old = await tx.brandShopItem.create({
      data: {
        brandId, shopId: shop.shopId, name: 'Old', appItemId, upc: '123',
        source: 'other', available: false, lastError: 'Failed', lastSeenAt: new Date(0),
      },
    });
    await tx.brandShopItem.create({
      data: { brandId, shopId: shop.shopId, name: 'Remove', appItemId: 'stale', lastSeenAt: new Date(0) },
    });
    const name = "O'Hara — café";
    assert.equal(await sync.replaceShopMenu(shop.id, [...items, { app_item_id: appItemId, name }]), 202);
    const global = await tx.brandItem.findUniqueOrThrow({ where: { id: original.id } });
    assert.equal(global.name, name);
    assert.equal(global.imageUrl, 'https://example.com/i.png');
    assert.equal(global.sourceCity, null);
    assert.equal(global.sourceShopId, shop.shopId);
    assert.equal(global.upc, null);
    const saved = await tx.brandShopItem.findUniqueOrThrow({ where: { id: old.id } });
    assert.equal(saved.available, true);
    assert.equal(saved.source, 'menu');
    assert.equal(saved.lastError, null);
    assert.equal(saved.name, name);
    assert.equal(saved.upc, null);
    const result = await tx.shop.findUniqueOrThrow({ where: { id: shop.id } });
    assert.equal(result.menuItemCount, 202);
    assert.equal(result.menuSyncStatus, 'done');
    assert.deepEqual(saved.lastSeenAt, result.menuSyncedAt);
    assert.deepEqual(global.lastSeenAt, result.menuSyncedAt);
    assert.equal(await tx.brandShopItem.count({ where: { brandId, shopId: shop.shopId } }), 202);
    assert.equal(await tx.brandShopItem.count({ where: { brandId, appItemId: 'stale' } }), 0);
    const retained = await tx.brandShopItem.findFirstOrThrow({ where: { brandId, shopId: other.shopId } });
    assert.equal(retained.upc, '001');
    assert.equal(retained.name, 'First');
    throw rollback;
  }), err => err === rollback);
});
