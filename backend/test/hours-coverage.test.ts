import { strict as assert } from 'node:assert';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { PrismaClient } from '@prisma/client';
import { SpecialHoursService } from '../src/tasks/special-hours.service';

const brand = { id: randomUUID(), brandId: '5700000000000000011', country: 'MX', brandName: 'Example',
  application: { id: randomUUID(), appId: '5700000000000000021' } };
const other = { ...brand, id: randomUUID(), brandId: '5700000000000000012', brandName: 'Second' };
const stores = [0, 1, 2, 3, 4, 5].map(i => ({
  id: randomUUID(), brandId: i === 5 ? other.id : brand.id, shopId: '570000000000000009' + i,
  appShopId: 'code-' + i, name: 'Store ' + i, periods: [],
}));
const plan = {
  issues: [], fingerprint: 'validated-file', live: true, simulation: false,
  plans: [
    { weekly: true, groups: [{ brand, shops: [{ ...stores[0], week: [] }] }] },
    { weekly: false, groups: [{ brand, shops: stores.slice(0, 4) }, { brand: other, shops: [stores[5]] }] },
  ],
} as unknown as Awaited<ReturnType<SpecialHoursService['prepare']>>;
const makeService = (db: unknown) => new SpecialHoursService(db as never, {} as never, {} as never, {} as never,
  { get: () => 'true', getOrThrow: () => 'hours-preview-test' } as never);

test('preview counts each authorized store once, and a missing table cannot invalidate a signature or dispatch', async t => {
  const inputs: string[] = [];
  const service = makeService({
    $queryRaw: async (_sql: unknown, json: string) => {
      inputs.push(json);
      if (inputs.length > 1) throw new Error('missing table');
      return [{ remote: brand.brandId, total: 4, confirmed: 1, lastReadAt: null },
        { remote: other.brandId, total: 1, confirmed: 0, lastReadAt: null }];
    },
  });
  t.mock.method(service, 'prepare', async () => plan);
  const args = ['pilot', {} as never, {} as never] as const;
  const preview = await service.preview(...args);
  assert.ok(preview.confirmation);
  assert.equal(JSON.parse(inputs[0]).length, 5);
  assert.ok(!inputs[0].includes(stores[4].id));
  assert.deepEqual(preview.groups.map(g => g.coverage?.pending), [3, 3, 1]);
  assert.doesNotMatch(JSON.stringify(preview), /appShopId|code-/);
  assert.equal(JSON.stringify(plan).includes('coverage'), false);
  const unavailable = await service.preview(...args);
  assert.equal(unavailable.groups[0].coverage, null);
  assert.ok(unavailable.confirmation);
  assert.equal((await service.validateSubmission(...args, preview.confirmation)).plan, plan);
  assert.equal(inputs.length, 2);
});

const url = process.env.HOURS_COVERAGE_TEST_DATABASE_URL;
test('PostgreSQL: only current, confirmed tuples count and both types of hours share the same brand coverage', {
  skip: url ? false : 'Set HOURS_COVERAGE_TEST_DATABASE_URL to a disposable local database',
}, async () => {
  const endpoint = new URL(url!);
  assert.ok(['127.0.0.1', 'localhost'].includes(endpoint.hostname));
  assert.ok(['/audit28', '/hours_test'].includes(endpoint.pathname));
  const db = new PrismaClient({ datasources: { db: { url } } });
  const rollback = new Error('rollback test only');
  try {
    await assert.rejects(db.$transaction(async tx => {
      const now = new Date();
      for (const [i, shop] of stores.slice(0, 5).entries()) {
        const at = i === 1 ? new Date(+now - 25 * 3_600_000) : now;
        await tx.$executeRaw`
          INSERT INTO store_fetch_check (shop_uuid, application_id, brand_id, remote_brand, remote_app, shop_id,
            app_shop_id, checked_at, confirmed_at, reason)
          VALUES (${shop.id}::uuid, ${brand.application.id}::uuid, ${brand.id}::uuid, ${brand.brandId},
            ${brand.application.appId}, ${shop.shopId}, ${i === 2 ? 'replaced' : shop.appShopId},
            ${at}, ${at}, ${i === 3 ? 'limited' : 'confirmed'})
        `;
      }
      const groups = await makeService(tx).previewWithCoverage(plan);
      assert.deepEqual(groups[0].coverage, { total: 4, confirmed: 1, pending: 3, lastReadAt: now });
      assert.deepEqual(groups[0].coverage, groups[1].coverage);
      assert.deepEqual(groups[2].coverage, { total: 1, confirmed: 0, pending: 1, lastReadAt: null });
      throw rollback;
    }), error => error === rollback);
  } finally {
    await db.$disconnect();
  }
});
