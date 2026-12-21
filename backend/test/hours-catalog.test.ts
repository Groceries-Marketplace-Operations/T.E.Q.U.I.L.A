import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import type { Prisma } from '@prisma/client';
import type { JwtUser } from '../src/auth/types/jwt-user.interface';
import { HoursCatalogService, readHoursSelection } from '../src/tasks/hours-catalog.service';
import { openHoursWorkbook } from '../src/tasks/special-hours';
import { SpecialHoursController } from '../src/tasks/special-hours.controller';
import { hoursExampleBrandScope } from '../src/tasks/hours-brand-scope';
import { BUSINESS_HOURS_HANDLER } from '../src/tasks/business-hours';

const user: JwtUser = {
  id: 'creator', roles: ['user'], email: 'creator@example.com', sectionId: null, adminModules: [], bpoPermissions: [],
};
const eligible = { deletedAt: null, status: { in: ['integrated', 'online'] } };
const active = { deletedAt: null, application: { is: { deletedAt: null } } };
const brands = ['Market', 'Pharmacy', 'Corner'].map((brandName, i) => ({
  id: 'b' + i, brandId: '100000000000000000' + i, brandName, _count: { shops: 2 },
}));
const shops = brands.flatMap(b => ['North', 'South'].map((name, i) => ({
  brandId: b.id, shopId: '57000000000000000' + b.id.slice(1) + i, name,
})));
const all = { brandId: brands[0].brandId, scope: 'all', shopIds: [] };
const each = { brandId: brands[1].brandId, scope: 'each', shopIds: [] };
const selected = { brandId: brands[2].brandId, scope: 'selected', shopIds: [shops[5].shopId] };

function mockCatalog(brandRows: unknown[] = [], shopRows: unknown[] = []) {
  const brandQueries: Prisma.BrandFindManyArgs[] = [];
  const shopQueries: Prisma.ShopFindManyArgs[] = [];
  const service = new HoursCatalogService({
    brand: { findMany: async (args: Prisma.BrandFindManyArgs) => { brandQueries.push(args); return brandRows; } },
    shop: { findMany: async (args: Prisma.ShopFindManyArgs) => { shopQueries.push(args); return shopRows; } },
  } as never);
  return { service, brandQueries, shopQueries };
}

test('catalog requests require explicit scopes, unique IDs and exact text identifiers', () => {
  const body = { mode: 'special', selections: [all, each, selected] };
  assert.deepEqual(readHoursSelection(body), { ...body, limit: 20000 });
  for (const value of [null, {}, { ...body, mode: 'unknown' }, { ...body, selections: {} },
    { ...body, selections: [all, all] }]) {
    assert.throws(() => readHoursSelection(value), /selected brands and stores/);
  }
  for (const selection of [
    null, { ...all, scope: 'unknown' }, { ...all, brandId: Number(all.brandId) }, { ...all, brandId: '1e4' },
    { ...all, shopIds: selected.shopIds }, { ...each, shopIds: selected.shopIds }, { ...selected, shopIds: [] },
    { ...selected, shopIds: [Number(shops[5].shopId)] }, { ...selected, shopIds: ['123'] },
    { ...selected, shopIds: [shops[5].shopId, shops[5].shopId] },
  ]) assert.throws(() => readHoursSelection({ ...body, selections: [selection] }), /selected brands and stores/);
});

test('the row cap includes both starter rows and stores expanded by the server', async () => {
  const shopIds = Array.from({ length: 10000 }, (_, i) => '570000000000000' + String(i).padStart(4, '0'));
  const full = { mode: 'both', selections: [{ ...selected, shopIds }] };
  assert.equal(readHoursSelection(full).limit, 10000);
  assert.throws(() => readHoursSelection({ ...full, selections: [...full.selections, all] }), /20,000/);
  const { service, shopQueries } = mockCatalog([{ ...brands[1], _count: { shops: 10001 } }]);
  await assert.rejects(service.template({ mode: 'both', selections: [each] }), /20,000/);
  assert.equal(shopQueries.length, 0);
});

test('every authorized role sees the same integrated brands regardless of OP', async () => {
  const brand = { brandId: all.brandId, brandName: 'Market', country: 'MX' };
  const { service, brandQueries } = mockCatalog([
    { ...brand, _count: { shops: 2 } }, { ...brand, brandId: 'bad', _count: { shops: 1 } },
  ]);
  const validation = { assertTaskTypeAccess: async () => ({
    active: true, stepDefinitions: [{ executionType: 'automatic', handler: { name: BUSINESS_HOURS_HANDLER } }],
  }) };
  const controller = new SpecialHoursController({} as never, {} as never, validation as never, service, {} as never);
  for (const role of ['user', 'bpo', 'director', 'admin', 'super_admin'] as const) {
    const rows = await controller.brands('pilot', { ...user, roles: [role] });
    assert.deepEqual(rows, [{ ...brand, count: 2 }]);
    const query = brandQueries.pop()!;
    assert.deepEqual(query.where, { ...active, shops: { some: eligible } });
    assert.deepEqual(query.select?._count, { select: { shops: { where: eligible } } });
  }
});

test('private example downloads still require ownership or an administrator role', () => {
  assert.deepEqual(hoursExampleBrandScope(user), { deletedAt: null, ownerId: user.id });
  assert.deepEqual(hoursExampleBrandScope({ ...user, roles: ['admin'] }), { deletedAt: null });
});

test('store search uses integrated brands and paginates without returning private fields', async () => {
  const { service, shopQueries } = mockCatalog([], Array(51).fill({ name: 'Central', city: 'North', shopId: shops[0].shopId }));
  await assert.rejects(service.shops('wrong'), /selected brands/);
  await assert.rejects(service.shops(all.brandId, '', '-1'), /selected brands/);
  await assert.rejects(service.shops(all.brandId, 'a'.repeat(121)), /selected brands/);
  assert.equal(shopQueries.length, 0);
  const result = await service.shops(all.brandId, '  north ', '2');
  assert.equal(result.rows.length, 50);
  assert.equal(result.more, true);
  const query = shopQueries[0];
  assert.equal(query.skip, 100);
  assert.equal(query.take, 51);
  const like = { contains: 'north', mode: 'insensitive' };
  assert.deepEqual(query.where, {
    ...eligible, brand: { ...active, brandId: all.brandId }, OR: [{ name: like }, { shopId: like }, { city: like }],
  });
  assert.deepEqual(query.select, { shopId: true, name: true, city: true });
});

test('a mixed download rechecks integrations and uses the catalog as the only source of labels', async () => {
  const { service, brandQueries, shopQueries } = mockCatalog(brands, [shops[2], shops[3], shops[5]]);
  const selections = [all, each, { ...selected, brandName: 'Forged', storeName: '=1+1' }];
  const book = await openHoursWorkbook(await service.template({ mode: 'special', selections }));
  assert.deepEqual(brandQueries[0].where, {
    ...active, brandId: { in: brands.map(b => b.brandId) }, shops: { some: eligible },
  });
  assert.deepEqual(shopQueries[0].where, {
    ...eligible, brand: { ...active, id: { in: brands.map(b => b.id) } },
    OR: [{ brandId: { in: [brands[1].id] } }, { shopId: { in: selected.shopIds } }],
  });
  const sheet = book.worksheets[0];
  const rows = [8, 9, 10, 11].map(r => [2, 3, 4, 5].map(c => sheet.getCell(r, c).value));
  assert.deepEqual(rows, [
    ['Market', all.brandId, 'ALL', null],
    ['Pharmacy', each.brandId, shops[2].shopId, 'North'],
    ['Pharmacy', each.brandId, shops[3].shopId, 'South'],
    ['Corner', selected.brandId, shops[5].shopId, 'South'],
  ]);
  assert.equal(sheet.getRow(12).actualCellCount, 0);
});

test('forged, inactive or reassigned shops, revoked brands and changed expansion counts fail closed', async () => {
  const request = { mode: 'weekly', selections: [selected] };
  const denied = mockCatalog();
  await assert.rejects(denied.service.template(request), /no longer available/);
  assert.equal(denied.shopQueries.length, 0);
  for (const returned of [[], [shops[0]], [shops[4]], [{ ...shops[5], shopId: '12' }]]) {
    const { service } = mockCatalog([brands[2]], returned);
    await assert.rejects(service.template(request), /no longer available/);
  }
  const changed = mockCatalog([brands[1]], [shops[2]]);
  await assert.rejects(changed.service.template({ mode: 'both', selections: [each] }), /no longer available/);
});

test('catalog and template routes check task access and exclude both classic tasks', async () => {
  const validation = { assertTaskTypeAccess: async (type: string) => {
    if (type === 'restricted') throw new Error('Access denied');
    return { active: true, stepDefinitions: [{ executionType: 'automatic', handler: { name: type } }] };
  } };
  const controller = new SpecialHoursController({} as never, {} as never, validation as never, {} as never, {} as never);
  for (const type of ['restricted', 'schedule_update_permanent', 'schedule_update_dates']) {
    const denied = type === 'restricted' ? /Access denied/ : /Select a business hours task/;
    await assert.rejects(controller.brands(type, user), denied);
    await assert.rejects(controller.shops(type, user, all.brandId), denied);
    await assert.rejects(controller.timing(type, user, 'invalid'), denied);
    await assert.rejects(controller.generate(type, user, { mode: 'both', selections: [] }, {} as never), denied);
  }
});
