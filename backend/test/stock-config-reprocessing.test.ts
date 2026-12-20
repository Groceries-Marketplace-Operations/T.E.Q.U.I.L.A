import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { StockControlItemService } from '../src/file-integrations/stock-control-item.service';
import { transformSorianaStock } from '../src/file-integrations/stock-transform.util';

const source = {
  id: '11111111-1111-4111-8111-111111111111', name: 'Soriana', brands: [{ id: 'brand', brandName: 'Soriana' }],
  stockLayout: { shopColumn: 1, upcColumn: 2, stockColumn: 6, columnCount: 6, delimiter: "|" },
  shopCount: 1, shopIds: ['5764608172506285738'], appShopIds: ['11'], filePattern: 'preciosdidi*',
};

test('changing the configured targets revisits done files and retains previously reduced values', async () => {
  const priorTargets = [{ appShopId: '11', upc: '111', overrides: [
    { operator: 'any', value: 0, action: 'subtract', setTo: 2 },
  ] }];
  const first = transformSorianaStock('11|111||||10\n11|222||||9\n', [], priorTargets);
  const state: any = { status: 'done', stockFingerprint: first.outputFingerprint,
    stockOutputValues: first.outputSnapshot };
  let engineData: any;
  const tx = {
    stockControlItemRule: { findMany: async () => [
      { appShopId: '11', upc: '111', conditions: priorTargets[0].overrides },
      { appShopId: '11', upc: '222', conditions: [{ operator: 'gt', value: 2, setTo: 0 }] },
    ] },
    fileIntegrationRule: {
      findFirst: async () => ({ id: 'engine', active: false }),
      update: async ({ data }: any) => { engineData = data; },
    },
    fileIntegrationFileState: { updateMany: async ({ data }: any) => { Object.assign(state, data); } },
  };
  const service = new StockControlItemService({} as never, {} as never);
  await (service as any).syncEngine(tx, 'actor', source);
  assert.equal(state.status, 'pending');
  assert.equal(state.stockFingerprint, null, 'a new target must bypass the whole-file stock fingerprint shortcut');
  assert.deepEqual(state.stockOutputValues, first.outputSnapshot, 'do not forget previous reductions');
  const next = transformSorianaStock(first.output, [], engineData.stockTargets, 5, state.stockOutputValues);
  assert.equal(next.output, '11|111||||8\n11|222||||0\n');
  assert.equal(next.rowsChanged, 1);
  assert.equal(next.rowsAlreadyAdjusted, 1);
});

test('stock rule mutations are rejected before writing while execution is pending or running', async () => {
  let writes = 0;
  let lockAcquired = false;
  const tx = {
    $queryRaw: async () => { lockAcquired = true; return []; },
    sftpApplication: { findFirst: async () => ({ ...source, brandLinks: [{ brandId: 'brand' }] }) },
    brand: { findMany: async () => source.brands },
    shop: { findMany: async () => [{ appShopId: '11', shopId: source.shopIds[0] }] },
    fileIntegrationExecution: { count: async ({ where }: any) => {
      assert.equal(lockAcquired, true);
      assert.equal(where.rule.sftpApplicationId, source.id);
      return 1;
    } },
    stockControlItemRule: { createMany: async () => { writes++; } },
  };
  const service = new StockControlItemService({
    $transaction: async (action: (transaction: any) => unknown) => action(tx),
  } as never, {} as never);
  await assert.rejects(service.create({
    appShopIds: ['11'], upcs: ['111'], conditions: [{ operator: 'gt', value: 2, setTo: 0 }],
  }, 'actor'), /detén la ejecución/);
  assert.equal(writes, 0);
});

test('first stock engine is created paused with a 45-minute interval', async () => {
  let engine: any;
  const tx = {
    stockControlItemRule: { findMany: async () => [
      { appShopId: '11', upc: '111', conditions: [{ operator: 'gt', value: 2, setTo: 0 }] },
    ] },
    fileIntegrationRule: {
      findFirst: async () => null,
      create: async ({ data }: any) => { engine = data; },
    },
  };
  const service = new StockControlItemService({} as never, {} as never);
  await (service as any).syncEngine(tx, 'actor', source);
  assert.equal(engine.sftpApplicationId, source.id);
  assert.equal(engine.active, false);
  assert.equal(engine.intervalMinutes, 45);
  assert.deepEqual(engine.stockRunTimes, []);
});
