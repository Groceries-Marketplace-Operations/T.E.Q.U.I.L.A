import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { ForbiddenException } from '@nestjs/common';
import { AccountRole } from '@prisma/client';
import type { JwtUser } from '../src/auth/types/jwt-user.interface';
import { FileIntegrationsController } from '../src/file-integrations/file-integrations.controller';
import { resolveStockSource, stockSourceOptions } from '../src/file-integrations/stock-source.util';

const user = { id: 'admin', roles: [AccountRole.admin], sectionId: null } as JwtUser;
const id = '33333333-3333-4333-8333-333333333333';
const account = { id, name: 'Woolworth', brandLinks: [{ brandId: 'del-sol' }] };
function fixture(permissions: string[]) {
  const db = {
    sftpApplication: {
      findMany: async ({ where }: any) => {
        assert.deepEqual(where, { deletedAt: null, active: true, purpose: 'catalog', stockControlEnabled: true });
        return [{ name: 'unlinked', brandLinks: [] }, account];
      },
      findFirst: async ({ where }: any) => where.id === id && where.stockControlEnabled ? account : null,
    },
    brand: { findMany: async () => [{ id: 'del-sol', brandName: 'Del Sol' }] },
    shop: { findMany: async () => [{ shopId: '1234', appShopId: '0011' }] },
    stockControlItemRule: { findMany: async ({ where }: any) => {
      assert.equal(where.sftpApplicationId, id);
      return [{ appShopId: '11', upc: '000111' }];
    } },
  };
  const controller = new FileIntegrationsController({} as never, db as never, {
    can: async (_user: JwtUser, required: string[]) => required.some(key => permissions.includes(key)),
  } as never, {} as never, {} as never);
  return { controller, db };
}

test('stock-only access does not grant dictionary, processing or unrelated integrations', async () => {
  const { controller } = fixture(['integrations.stock_control']);
  assert.deepEqual(await controller.stockSources(user), [{
    id, name: 'Woolworth', shopCount: 1, stockLayoutVerifiedAt: null,
    stockLayout: { shopColumn: 1, upcColumn: 2, stockColumn: 6, columnCount: 6, delimiter: '|' }, brands: [{ id: 'del-sol', brandName: 'Del Sol' }],
  }]);
  await assert.rejects(controller.dictionary(user), ForbiddenException);
  await assert.rejects(controller.list('price_filter', user), ForbiddenException);
  await assert.rejects(controller.setStockEngine(user, { enabled: true }, id), ForbiddenException);
  await assert.rejects(controller.stockSources({ ...user, roles: [AccountRole.user] }), ForbiddenException);
  await assert.rejects(fixture([]).controller.stockSources(user), ForbiddenException);
  assert.equal((await fixture(['integrations.sftp_processing']).controller.stockSources(user)).length, 1);
});

test('duplicate shop IDs after trimming zeros make a catalog ambiguous', async () => {
  const { db } = fixture([]);
  db.shop.findMany = async () => [{ shopId: '1234', appShopId: '0011' }, { shopId: '5678', appShopId: '11' }];
  await assert.rejects(resolveStockSource(db as never, id), /único/);
  assert.deepEqual(await stockSourceOptions(db as never), []);
  await assert.rejects(resolveStockSource(db as never, 'invalid'), /válida/);
  await assert.rejects(resolveStockSource(db as never, '22222222-2222-4222-8222-222222222222'), /habilitado/);
});

test('Del Sol preview uses a Soriana-format CSV and excludes only account-specific overrides', async () => {
  const { controller } = fixture(['integrations.stock_control', 'integrations.stock_control.configure']);
  const file = { buffer: Buffer.from('11|000111|a|b|c|5\n11|000222|a|b|c|5\n') } as Express.Multer.File;
  const preview = (appShopId: string) => controller.stockPreview(user, file, {
    stockTargets: JSON.stringify([{ appShopId, upc: '*', overrides: [{ operator: 'gt', value: 2, setTo: 0 }] }]),
  }, id);
  const result = await preview('11');
  assert.equal(result.rowsRead, 2);
  assert.equal(result.rowsExcluded, 1);
  assert.equal(result.rowsChanged, 1);
  await assert.rejects(preview('12'), /no pertenecen/);
});
