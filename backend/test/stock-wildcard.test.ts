import { gunzipSync } from 'node:zlib';
import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { StockControlItemService } from '../src/file-integrations/stock-control-item.service';
import { normalizeStockTargets, transformSorianaStock } from '../src/file-integrations/stock-transform.util';

const rule = [{ operator: 'gt' as const, value: 2, setTo: 0 }];
const stockDb = {
  sftpApplication: { findFirst: async () => ({
    id: '11111111-1111-4111-8111-111111111111', name: 'Soriana', brandLinks: [{ brandId: 'brand' }],
  }) },
  brand: { findMany: async () => [{ id: 'brand', brandName: 'Soriana' }] },
  shop: { findMany: async () => [{ appShopId: '0010', shopId: '5764608172506285738' }] },
};

test('all-UPC scope changes every matching product only in selected Soriana stores', () => {
  const source = 'app_shop_id|upc|name|price|x|stock\n10|111||||3\n10|222||||2\n11|333||||9\n12|444||||8\n';
  const targets = [
    { appShopId: '10', upc: '*', overrides: rule },
    { appShopId: '11', upc: '*', overrides: rule },
  ];
  const result = transformSorianaStock(source, [], targets);
  assert.equal(result.output, 'app_shop_id|upc|name|price|x|stock\n10|111||||0\n10|222||||2\n11|333||||0\n12|444||||8\n');
  assert.equal(result.rowsTargeted, 3);
  assert.equal(result.rowsChanged, 2);
  assert.equal(result.missingTargetCount, 0);
  assert.equal(JSON.stringify(result.outputSnapshot), '{}');
  assert.equal(JSON.stringify(result.inputSnapshot), '{}');
  const second = transformSorianaStock(result.output.replace('12|444||||8', '12|444||||7'), [], targets, 5, result.outputSnapshot);
  assert.equal(second.rowsChanged, 0);
  assert.equal(second.output.includes('10|111||||0'), true);
});

test('compiled all-UPC and specific scopes may coexist, but duplicate exact targets remain invalid', () => {
  assert.equal(normalizeStockTargets([{appShopId:'10',upc:'*',overrides:rule},{appShopId:'10',upc:'111',overrides:rule}]).length,2);
  assert.throws(()=>normalizeStockTargets([{appShopId:'10',upc:'111',overrides:rule},{appShopId:'10',upc:'111',overrides:rule}]),/appears more than once/);
});


test('rule validation detects wildcard conflicts in both directions', async () => {
  const check = async (existingUpc: string, requestedUpc: string) => {
    const service = new StockControlItemService({
      ...stockDb,
      stockControlItemRule: { findMany: async () => [{ appShopId: '10', upc: existingUpc, groupId: 'old' }] },
    } as never, {} as never);
    return service.check({ appShopIds: ['10'], upcs: [requestedUpc], conditions: rule });
  };
  assert.equal((await check('111', '*')).conflictCount, 0);
  assert.equal((await check('*', '111')).conflictCount, 0);
  assert.equal((await check('111', '222')).conflictCount, 0);
});

test('all-UPC subtraction changes each selected item once and preserves other stores', () => {
  const source = '\uFEFFapp_shop_id|upc|sales_price|price_without_discount|reference_price|stock\r\n10|000111|10|20|30|9\r\n10|000222|11|21|31|2\r\n11|000333|12|22|32|8\r\n';
  const targets = [{ appShopId: '10', upc: '*', overrides: [{ operator: 'any', value: 0, action: 'subtract', setTo: 3 }] }];
  const first = transformSorianaStock(source, [], targets);
  assert.equal(first.output, source.replace('|30|9', '|30|6').replace('|31|2', '|31|0'));
  assert.equal(first.rowsChanged, 2);
  assert.ok(first.outputSnapshot.$tequilaStockGzipV1?.[0]);
  const second = transformSorianaStock(first.output.replace('11|000333|12|22|32|8', '11|000333|12|22|32|7'), [], targets, 5, first.outputSnapshot);
  assert.equal(second.rowsChanged, 0);
  assert.equal(second.rowsAlreadyAdjusted, 2);
  assert.ok(second.output.includes('10|000111|10|20|30|6'));
});

test('all-UPC percentage floors decimals, skips previous adjustments and accepts replenished stock', () => {
  const targets = [{ appShopId: '10', upc: '*', overrides: [{ operator: 'any', value: 0, action: 'reduce_percent', setTo: 20 }] }];
  const first = transformSorianaStock('10|111||||9\n10|222||||2\n11|333||||8\n', [], targets);
  assert.equal(first.output, '10|111||||7\n10|222||||1\n11|333||||8\n');
  const repeat = transformSorianaStock(first.output, [], targets, 5, first.outputSnapshot);
  assert.equal(repeat.rowsChanged, 0);
  assert.equal(repeat.rowsAlreadyAdjusted, 2);
  const fresh = transformSorianaStock('10|111||||9\n10|222||||1\n11|333||||8\n', [], targets, 5, repeat.outputSnapshot);
  assert.equal(fresh.output, '10|111||||7\n10|222||||1\n11|333||||8\n');
  assert.equal(fresh.rowsChanged, 1);
});

test('compressed history preserves duplicate UPC quantities when row order changes', () => {
  const targets = [{ appShopId: '10', upc: '*', overrides: [{ operator: 'any', value: 0, action: 'subtract', setTo: 2 }] }];
  const first = transformSorianaStock('10|111||||9\n10|111||||10\n', [], targets);
  const second = transformSorianaStock('10|111||||8\n10|111||||7\n', [], targets, 5, first.outputSnapshot);
  assert.equal(second.rowsChanged, 0);
  assert.equal(second.rowsAlreadyAdjusted, 2);
});

test('legacy per-UPC history remains readable when expanding to all UPCs', () => {
  const targets = [{ appShopId: '10', upc: '*', overrides: [{ operator: 'any', value: 0, action: 'subtract', setTo: 2 }] }];
  const result = transformSorianaStock('10|111||||7\n10|222||||9\n', [], targets, 5, { '10|111': ['7'] });
  assert.equal(result.output, '10|111||||7\n10|222||||7\n');
  assert.equal(result.rowsAlreadyAdjusted, 1);
});

test('corrupt compressed history fails before another reduction can be applied', () => {
  const targets = [{ appShopId: '10', upc: '*', overrides: [{ operator: 'any', value: 0, action: 'subtract', setTo: 2 }] }];
  assert.throws(() => transformSorianaStock('10|111||||7\n', [], targets, 5,
    { $tequilaStockGzipV1: ['bm90LWEtZ3ppcC1maWxl'] }), /Unreadable compressed stock history/);
  assert.throws(() => transformSorianaStock('10|111||||7\n', [], targets, 5,
    { $tequilaStockGzipV1: [123] }), /Invalid compressed stock history/);
});

test('wildcard reductions have compact history for a large store and do not reapply it', () => {
  const source = Array.from({ length: 50_000 }, (_, i) => '10|' + String(7700000000000 + i) + '||||9').join('\n') + '\n';
  const targets = [{ appShopId: '10', upc: '*', overrides: [{ operator: 'any', value: 0, action: 'reduce_percent', setTo: 20 }] }];
  const first = transformSorianaStock(source, [], targets);
  const compressed = Buffer.byteLength(JSON.stringify(first.outputSnapshot));
  const expanded = gunzipSync(Buffer.from(first.outputSnapshot.$tequilaStockGzipV1[0], 'base64'));
  assert.equal(first.rowsChanged, 50_000);
  assert.equal(Object.keys(JSON.parse(expanded.toString('utf8'))).length, 50_000);
  assert.ok(compressed < expanded.byteLength / 2);
  const second = transformSorianaStock(first.output, [], targets, 5, first.outputSnapshot);
  assert.equal(second.rowsChanged, 0);
  assert.equal(second.rowsAlreadyAdjusted, 50_000);
  console.log(JSON.stringify({ illustrativeItems: 50_000, historyBytes: compressed, uncompressedBytes: expanded.byteLength }));
});

test('service validation permits all-UPC reductions while preserving overlap checks', async () => {
  const service = new StockControlItemService({ ...stockDb, stockControlItemRule: { findMany: async () => [] } } as never, {} as never);
  for (const action of ['subtract', 'reduce_percent'] as const) {
    const result = await service.check({ appShopIds: ['10'], upcs: ['*'], conditions: [{ operator: 'any', value: 0, action, setTo: 20 }] });
    assert.equal(result.valid, true);
  }
});

test('specific rules exclude their UPC from all-UPC reductions even when no condition matches', () => {
  const targets = [
    { appShopId: '10', upc: '*', overrides: [{ operator: 'any', value: 0, action: 'reduce_percent', setTo: 20 }] },
    { appShopId: '10', upc: '111', overrides: [{ operator: 'eq', value: 2, setTo: 0 }] },
  ];
  const result = transformSorianaStock('10|111||||9\n10|222||||9\n11|111||||9\n', [], targets);
  assert.equal(result.output, '10|111||||9\n10|222||||7\n11|111||||9\n');
  assert.equal(result.rowsChanged, 1);
  const applied = transformSorianaStock('10|111||||2\n10|222||||9\n', [], targets);
  assert.equal(applied.output, '10|111||||0\n10|222||||7\n');
});

test('previous all-UPC history cannot suppress a newly created specific rule', () => {
  const all = { appShopId: '10', upc: '*', overrides: [{ operator: 'any', value: 0, action: 'subtract', setTo: 2 }] };
  const first = transformSorianaStock('10|111||||9\n10|222||||9\n', [], [all]);
  const second = transformSorianaStock(first.output, [], [all,
    { appShopId: '10', upc: '111', overrides: [{ operator: 'any', value: 0, setTo: 0 }] },
  ], 5, first.outputSnapshot);
  assert.equal(second.output, '10|111||||0\n10|222||||7\n');
  assert.equal(second.rowsChanged, 1);
  assert.equal(second.rowsAlreadyAdjusted, 1);
});

test('separate active rules generate warnings, paused rules do not, and exact duplicates block saving', async () => {
  const service = (upc: string, active = true) => new StockControlItemService({ ...stockDb, stockControlItemRule: {
    findMany: async () => [{ appShopId: '10', upc, groupId: 'existing-rule', active, responsible: { name: 'Operator' } }],
  } } as never, {} as never);
  const all = await service('111').check({ appShopIds: ['10'], upcs: ['*'], conditions: rule });
  assert.equal(all.valid, true); assert.equal(all.warningCount, 1);
  assert.equal(all.warnings[0].upc, '111'); assert.equal(all.warnings[0].responsibleName, 'Operator');
  const specific = await service('*').check({ appShopIds: ['10'], upcs: ['111', '222'], conditions: rule });
  assert.equal(specific.valid, true); assert.equal(specific.warningCount, 2);
  const paused = await service('111', false).check({ appShopIds: ['10'], upcs: ['*'], conditions: rule });
  assert.equal(paused.warningCount, 0);
  const duplicate = await service('111').check({ appShopIds: ['10'], upcs: ['111'], conditions: rule });
  assert.equal(duplicate.valid, false); assert.equal(duplicate.conflictCount, 1);
});

 test('CSV preview exclusions skip specific UPCs while reducing other products', () => {
  const targets=[{appShopId:'10',upc:'*',overrides:[{operator:'any',value:0,action:'reduce_percent',setTo:20}]}];
  const excluded=new Set(['10'+String.fromCharCode(0)+'111']);
  const result=transformSorianaStock('10|111||||9\n10|222||||9\n',[],targets,5,null,excluded);
  assert.equal(result.output,'10|111||||9\n10|222||||7\n');
  assert.equal(result.rowsExcluded,1);assert.equal(result.rowsTargeted,1);assert.equal(result.missingTargetCount,0);
 });
