import { FileIntegrationsService } from '../src/file-integrations/file-integrations.service';
import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { StockLayoutPreviewService } from '../src/file-integrations/stock-layout-preview.service';
import { assertStockLayoutVerified, normalizeStockLayout } from '../src/file-integrations/stock-layout.util';
import { localDateKey } from '../src/file-integrations/daily-status-activation.util';

const id = '22222222-2222-4222-8222-222222222222';
const layout = { shopColumn: 2, upcColumn: 4, stockColumn: 1, columnCount: 4, delimiter: ';' };
const input = 'stock;app_shop_id;price;upc\n5;0011;3;000123\n2;11;12;000321\n';
const today = localDateKey(new Date(), 'America/Mexico_City').replace(/-/g, '');
const fileName = 'preciosdidi_suc_11_' + today + '_2.csv';

function fixture({ remote = input, simulate = false, changed = false } = {}) {
  const writes: any[] = [];
  const reads: string[] = [];
  const account = { id, name: 'Woolworth', stockLayout: layout, updatedAt: new Date(100),
    brandLinks: [{ brandId: 'del-sol' }], stockLayoutVerifiedAt: null };
  const engine = simulate ? { id: 'engine', stockTargets: [{ appShopId: '11', upc: '*',
    overrides: [{ operator: 'gt', value: 2, setTo: 0 }] }], stockRules: [] } : null;
  const db: any = {
    sftpApplication: {
      findFirst: async () => account,
      update: async (args: any) => { writes.push(args); return args.data; },
    },
    brand: { findMany: async () => [{ id: 'del-sol', brandName: 'Del Sol' }] },
    shop: { findMany: async () => [{ shopId: '111', appShopId: '0011' }, { shopId: '112', appShopId: '12' }] },
    fileIntegrationRule: { findFirst: async () => engine },
    fileIntegrationFileState: { findUnique: async () => null },
    $queryRaw: async () => [],
    $transaction: async (action: any) => {
      if (changed) account.updatedAt = new Date(200);
      return action(db);
    },
  };
  const sftp = {
    withClient: async (accountId: string, action: any) => {
      assert.equal(accountId, id);
      return action({
        list: async () => remote ? [fileName, fileName.replace('_11_', '_22_'), 'other.csv'].map((name, i) => ({
          name, type: '-', modifyTime: Date.now() - 1000 + i, size: Buffer.byteLength(remote),
        })) : [],
        get: async (name: string) => { reads.push(name); return Buffer.from(remote); },
      }, '/');
    },
    safeRemotePath: (root: string, name: string) => root + name,
  };
  const service = new StockLayoutPreviewService(db, sftp as never);
  const local = (text = input, name = 'sample.csv') => service.preview(id, { originalname: name, buffer: Buffer.from(text) });
  return { writes, reads, local, service };
}

test('a custom layout preview reads a local sample and persists only successful validation time', async () => {
  const { local, reads, writes } = fixture();
  const result = await local();
  assert.equal(result.rowsRead, 2);
  assert.equal(result.hasHeader, true);
  assert.equal(result.matchedShops, 1);
  assert.equal(result.simulation, null);
  assert.deepEqual(result.samples[0], { appShopId: '0011', upc: '000123', stock: '5' });
  assert.deepEqual(reads, []);
  assert.equal(writes.length, 1);
  assert.deepEqual(writes[0].where, { id });
  assert.deepEqual(Object.keys(writes[0].data), ['stockLayoutVerifiedAt']);
  assertStockLayoutVerified(result);
});

test('remote preview only reads current files of the selected stores and simulates without a write', async () => {
  const { service, reads, writes } = fixture({ simulate: true });
  const result = await service.preview(id);
  assert.deepEqual(reads, ['/' + fileName]);
  assert.equal(result.simulation?.rowsChanged, 1);
  assert.equal(result.simulation?.samples[0].before, '5');
  assert.equal(result.simulation?.samples[0].after, '0');
  assert.equal(writes.length, 1);
});

test('reject empty SFTP, wrong store, inconsistent filename, malformed rows and concurrent edits', async () => {
  const { service, local, writes } = fixture({ remote: '' });
  await assert.rejects(service.preview(id), /CSV local/);
  await assert.rejects(local('5;22;3;000111'), /no pertenecen/);
  await assert.rejects(local('5;12;3;000111', fileName), /file name|tienda/i);
  await assert.rejects(local(input + '7;12;4;666'), /una sola tienda/);
  await assert.rejects(local(input + 'x;11;3;000222'), /stock/i);
  await assert.rejects(local('5;11;3'), /columns|columna/i);
  await assert.rejects(local('stock;app_shop_id;price;upc'));
  assert.equal(writes.length, 0);
  const race = fixture({ changed: true });
  await assert.rejects(race.local(), /Cambió la configuración/);
  assert.equal(race.writes.length, 0);
});

test('invalid or overlapping column positions never pass, and unverified layouts are not executable', () => {
  for (const invalid of [{ stockColumn: 0 }, { stockColumn: 2 }, { columnCount: 101 }, { columnCount: 3 },
    { delimiter: '' }, { delimiter: '||' }, { shopColumn: '2' }, { upcColumn: 1.5 }]) {
    assert.throws(() => normalizeStockLayout({ ...layout, ...invalid }));
  }
  assert.throws(() => assertStockLayoutVerified({ stockLayoutVerifiedAt: null }), /prueba/);
});

test('manual and scheduled executions cannot enqueue an unverified account', async () => {
  const tx = {
    $queryRaw: async () => [],
    fileIntegrationRule: { findFirst: async () => ({ sftpApplicationId: id, active: true }) },
    fileIntegrationExecution: { findFirst: async () => null },
    sftpApplication: { findFirst: async () => ({
      id, name: 'Woolworth', brandLinks: [{ brandId: 'del-sol' }], stockLayoutVerifiedAt: null,
    }) },
    brand: { findMany: async () => [{ id: 'del-sol', brandName: 'Del Sol' }] },
    shop: { findMany: async () => [{ shopId: '111', appShopId: '11' }] },
  };
  const service = new FileIntegrationsService({
    $transaction: async (action: any) => action(tx),
  } as never, {} as never, { get: () => 'true' } as never);
  for (const trigger of ['manual', 'scheduled'] as const) {
    await assert.rejects(service.queueStockRule('engine', trigger), /prueba el formato/);
  }
});
