import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { normalizeOverrides, transformSorianaStock } from '../src/file-integrations/stock-transform.util';
import { DEFAULT_STOCK_LAYOUT } from '../src/file-integrations/stock-layout.util';

const rules = [{ above: 2, setTo: 0 }, { above: 8, setTo: 6 }];
const targets = [
  { appShopId: '1034', upc: '000124' },
  { appShopId: '1034', upc: '000125' },
  { appShopId: '1034', upc: '000126' },
];

test('legacy Soriana thresholds still load until their rules are migrated', () => {
  const source = '\uFEFFapp_shop_id|upc|sales_price|price_without_discount|reference_price|stock\r\n'
    + '1034|000123|12.00|13.00|14.00|2\r\n'
    + '1034|000124|12.00|13.00|14.00|3\r\n'
    + '1034|000125|12.00|13.00|14.00|8\r\n'
    + '1034|000126|12.00|13.00|14.00|9\r\n';
  const transformed = transformSorianaStock(source, rules, targets);
  assert.equal(transformed.rowsRead, 4);
  assert.equal(transformed.rowsTargeted, 3);
  assert.equal(transformed.rowsChanged, 3);
  assert.equal(transformed.hasHeader, true);
  assert.deepEqual(transformed.byRule, [
    { above: 8, setTo: 6, count: 1 },
    { above: 2, setTo: 0, count: 2 },
  ]);
  assert.equal(transformed.output, source.replace('|14.00|3\r\n', '|14.00|0\r\n')
    .replace('|14.00|8\r\n', '|14.00|0\r\n').replace('|14.00|9\r\n', '|14.00|6\r\n'));
  const secondRead = transformSorianaStock(transformed.output, rules, targets);
  assert.equal(secondRead.inputFingerprint, transformed.outputFingerprint);
});

test('headerless Soriana file is accepted but malformed rows are rejected before any remote write', () => {
  const one = [{ appShopId: '1034', upc: '123' }];
  assert.equal(transformSorianaStock('1034|123||||10\n', rules, one).output, '1034|123||||6\n');
  assert.throws(() => transformSorianaStock('1034|123||||10\n1034|124|bad\n', rules, one), /Line 2: expected six/);
  assert.throws(() => transformSorianaStock('1034|123||||bad\n', rules, one), /invalid stock/);
  const untouched = transformSorianaStock('1034|123||||10\n1035|123||||10\n', rules, one);
  assert.equal(untouched.output, '1034|123||||6\n1035|123||||10\n');
  assert.equal(untouched.rowsTargeted, 1);
});

test('legacy product overrides still take precedence until migration', () => {
  const source = '10|111|12|13|14|8\n11|111|12|13|14|8\n11|111|12|13|14|9\n11|112|12|13|14|8\n';
  const selected = [
    { appShopId: '10', upc: '111' },
    { appShopId: '11', upc: '111', overrides: [{ operator: 'eq', value: 8, setTo: 4 }] },
  ];
  const result = transformSorianaStock(source, rules, selected);
  assert.equal(result.output, '10|111|12|13|14|0\n11|111|12|13|14|4\n11|111|12|13|14|6\n11|112|12|13|14|8\n');
  assert.equal(result.customChanges, 1);
  assert.equal(result.rowsChanged, 3);
  assert.equal(result.byRule.find(rule => rule.above === 8)?.count, 1);
  assert.throws(() => transformSorianaStock(source, rules, [selected[1], selected[1]]), /more than once/);
});

test('each store and UPC has only its own conditions; unmatched stock remains unchanged', () => {
  const selected = [
    { appShopId: '10', upc: '111', overrides: [
      { operator: 'gt', value: 8, setTo: 6 }, { operator: 'gt', value: 2, setTo: 0 },
    ] },
    { appShopId: '11', upc: '111', overrides: [{ operator: 'eq', value: 8, setTo: 4 }] },
  ];
  const source = '10|111|12|13|14|8\n11|111|12|13|14|8\n11|111|12|13|14|9\n11|112|12|13|14|8\n';
  const result = transformSorianaStock(source, [], selected);
  assert.equal(result.output, '10|111|12|13|14|0\n11|111|12|13|14|4\n11|111|12|13|14|9\n11|112|12|13|14|8\n');
  assert.equal(result.rowsChanged, 2);
  assert.equal(result.customChanges, 2);
  assert.throws(() => transformSorianaStock(source, [], [{ appShopId: '10', upc: '111' }]), /at least one stock condition/);
});

test('subtract and percentage reduction apply to matching products without negative stock', () => {
  const source = '11|111||||10\n11|112||||9\n11|113||||2\n11|114||||5\n';
  const selected = [
    { appShopId: '11', upc: '111', overrides: [{ operator: 'any', value: 0, action: 'subtract', setTo: 3 }] },
    { appShopId: '11', upc: '112', overrides: [{ operator: 'any', value: 0, action: 'reduce_percent', setTo: 20 }] },
    { appShopId: '11', upc: '113', overrides: [{ operator: 'any', value: 0, action: 'subtract', setTo: 5 }] },
    { appShopId: '11', upc: '114', overrides: [
      { operator: 'any', value: 0, action: 'subtract', setTo: 2 },
      { operator: 'eq', value: 5, setTo: 1 },
    ] },
  ] as const;
  const result = transformSorianaStock(source, [], selected);
  assert.equal(result.output, '11|111||||7\n11|112||||7\n11|113||||0\n11|114||||1\n');
  assert.equal(result.customChanges, 4);
  assert.equal(transformSorianaStock(result.output, [], selected).inputFingerprint, result.outputFingerprint);
  assert.throws(() => normalizeOverrides([
    { operator: 'any', value: 0, action: 'subtract', setTo: 1 },
    { operator: 'any', value: 0, action: 'reduce_percent', setTo: 20 },
  ]), /distinct/);
  assert.throws(() => normalizeOverrides([{ operator: 'any', value: 0, action: 'reduce_percent', setTo: 120 }]), /Percentage reduction/);
});

test('exact comparisons take precedence over thresholds and the any-stock fallback', () => {
  const selected = [{ appShopId: '11', upc: '222', overrides: [
    { operator: 'any', value: 0, action: 'subtract', setTo: 1.5 },
    { operator: 'gt', value: 8, action: 'reduce_percent', setTo: 20 },
    { operator: 'eq', value: 8, setTo: 4 },
  ] }];
  const source = '11|222||||9\n11|222||||8\n11|222||||2\n';
  const result = transformSorianaStock(source, [], selected);
  assert.equal(result.output, '11|222||||7\n11|222||||4\n11|222||||0.5\n');
  assert.equal(result.rowsChanged, 3);
});

test('inclusive stock limits include their boundary and preserve exact-match priority', () => {
  const selected = [
    { appShopId: '11', upc: '111', overrides: [{ operator: 'lte', value: 2, setTo: 0 }] },
    { appShopId: '11', upc: '112', overrides: [{ operator: 'lte', value: 2, setTo: 0 }] },
    { appShopId: '11', upc: '113', overrides: [{ operator: 'gte', value: 8, setTo: 6 }] },
    { appShopId: '11', upc: '114', overrides: [
      { operator: 'gte', value: 8, setTo: 6 }, { operator: 'eq', value: 9, setTo: 4 },
    ] },
    { appShopId: '11', upc: '115', overrides: [
      { operator: 'gte', value: 8, setTo: 6 }, { operator: 'gt', value: 8, setTo: 5 },
    ] },
  ];
  const source = '11|111||||2\n11|112||||3\n11|113||||8\n11|114||||9\n11|115||||9\n';
  const result = transformSorianaStock(source, [], selected);
  assert.equal(result.output, '11|111||||0\n11|112||||3\n11|113||||6\n11|114||||4\n11|115||||5\n');
  assert.equal(result.rowsChanged, 4);
});

test('overlapping lower and upper stock limits are rejected before a CSV can be changed', () => {
  assert.throws(() => normalizeOverrides([
    { operator: 'gt', value: 8, setTo: 6 },
    { operator: 'lte', value: 9, setTo: 0 },
  ]), /se cruzan/);
  assert.throws(() => normalizeOverrides([
    { operator: 'gte', value: 8, setTo: 6 },
    { operator: 'lte', value: 8, setTo: 0 },
  ]), /se cruzan/);
  assert.doesNotThrow(() => normalizeOverrides([
    { operator: 'gt', value: 8, setTo: 6 },
    { operator: 'lte', value: 8, setTo: 0 },
  ]));
});

test('a changed unrelated product does not reduce an already adjusted UPC again', () => {
  const targets = [{ appShopId: '11', upc: '111', overrides: [
    { operator: 'any', value: 0, action: 'subtract', setTo: 3 },
  ] }];
  const first = transformSorianaStock('11|111||||10\n11|999||||5\n', [], targets);
  assert.equal(first.output, '11|111||||7\n11|999||||5\n');
  assert.deepEqual(first.outputSnapshot['11|111'], ['7']);

  const incoming = '11|111||||7\n11|999||||6\n';
  const second = transformSorianaStock(incoming, [], targets, 5, first.outputSnapshot);
  assert.notEqual(second.inputFingerprint, first.outputFingerprint);
  assert.equal(second.output, incoming);
  assert.equal(second.rowsChanged, 0);
  assert.equal(second.rowsAlreadyAdjusted, 1);

  const restocked = transformSorianaStock('11|111||||10\n11|999||||6\n', [], targets, 5, second.outputSnapshot);
  assert.equal(restocked.output, '11|111||||7\n11|999||||6\n');
  assert.equal(restocked.rowsChanged, 1);
});

test('previously adjusted duplicate UPC rows are recognized even if reordered', () => {
  const targets = [{ appShopId: '11', upc: '111', overrides: [
    { operator: 'any', value: 0, action: 'subtract', setTo: 2 },
  ] }];
  const first = transformSorianaStock('11|111||||10\n11|111||||11\n', [], targets);
  assert.deepEqual(first.outputSnapshot['11|111'], ['8', '9']);
  const second = transformSorianaStock('11|111||||9\n11|111||||8\n', [], targets, 5, first.outputSnapshot);
  assert.equal(second.rowsAlreadyAdjusted, 2);
  assert.equal(second.rowsChanged, 0);
  assert.equal(second.output, '11|111||||9\n11|111||||8\n');
});

test('fixed stock outputs are not chained after another product changes in the same file', () => {
  const targets = [{ appShopId: '11', upc: '111', overrides: [
    { operator: 'gt', value: 8, setTo: 6 }, { operator: 'gt', value: 3, setTo: 0 },
  ] }];
  const first = transformSorianaStock('11|111||||9\n11|222||||1\n', [], targets);
  assert.deepEqual(first.outputSnapshot['11|111'], ['6']);
  const incoming = first.output.replace('222||||1', '222||||2');
  const second = transformSorianaStock(incoming, [], targets, 5, first.outputSnapshot);
  assert.notEqual(first.outputFingerprint, second.inputFingerprint);
  assert.equal(second.output, incoming);
  assert.equal(second.rowsChanged, 0);
  assert.equal(second.rowsAlreadyAdjusted, 1);
  const restock = transformSorianaStock('11|111||||9\n11|222||||2\n', [], targets, 5, second.outputSnapshot);
  assert.equal(restock.output, '11|111||||6\n11|222||||2\n');
});

test('legacy and wildcard fixed thresholds also preserve non-idempotent outputs', () => {
  const legacy = [{ above: 8, setTo: 6 }, { above: 3, setTo: 0 }];
  const targets = [{ appShopId: '11', upc: '*' }];
  const first = transformSorianaStock('11|111||||9\n12|222||||1\n', legacy, targets);
  assert.deepEqual(first.outputSnapshot['11|111|*'], ['6']);
  const incoming = first.output.replace('222||||1', '222||||2');
  const second = transformSorianaStock(incoming, legacy, targets, 5, first.outputSnapshot);
  assert.equal(second.output, incoming);
  assert.equal(second.rowsAlreadyAdjusted, 1);
});

const customLayout = { shopColumn: 4, upcColumn: 3, stockColumn: 1, columnCount: 5, delimiter: ';' };
const reduceTwo = [{ appShopId: '11', upc: '*', overrides: [
  { operator: 'any', value: 0, action: 'subtract', setTo: 2 },
] }];

test('column preview reads original data and only edits stock, preserving BOM, quoting, price and line endings', () => {
  const source = '\uFEFFExistencias;Precio;Código de barras;Tienda;Descripción\r\n'
    + '" 9 ";130.00;000034;0011;Café\r\n'
    + ' 10 ;20.01;000035;011;Azúcar\n'
    + '1;20.00;000036;11;Sal';
  const result = transformSorianaStock(source, [], reduceTwo, 5, null,
    new Set(['11\0' + '000036']), customLayout, '00011');
  assert.equal(result.output, source.replace('" 9 "', '" 7 "').replace(' 10 ;', ' 8 ;'));
  assert.equal(result.hasHeader, true);
  assert.equal(result.rowsChanged, 2);
  assert.equal(result.rowsExcluded, 1);
  assert.deepEqual(result.layoutSamples, [
    { appShopId: '0011', upc: '000034', stock: '9' },
    { appShopId: '011', upc: '000035', stock: '10' },
    { appShopId: '11', upc: '000036', stock: '1' },
  ]);
  assert.deepEqual(result.layoutShopIds, ['11']);
  assert.deepEqual(result.samples[0], { line: 2, appShopId: '0011', upc: '000034', before: '9', after: '7' });
});

test('headerless custom files keep long string identifiers and return at most five preview rows', () => {
  const layout = { shopColumn: 3, upcColumn: 2, stockColumn: 1, columnCount: 3, delimiter: '\t' };
  const id = '5764608172506285739';
  const source = '\uFEFF10\t000123\t00' + id + '\n' + '10\t000124\t' + id + '\n'
    + '10\t000123\t011\n'.repeat(4) + '10\t000123\t12\n';
  const result = transformSorianaStock(source, rules, [{ appShopId: id, upc: '000123' }], 0, null, undefined, layout);
  assert.equal(result.hasHeader, false);
  assert.equal(result.output, source.replace('\uFEFF10', '\uFEFF6'));
  assert.equal(result.rowsChanged, 1);
  assert.equal(result.layoutSamples.length, 5);
  assert.deepEqual(result.layoutShopIds, [id, '11', '12']);
  assert.equal(result.layoutSamples[0].appShopId, '00' + id);
});

test('format changes preserve legacy fingerprints and histories, including reordered repeated UPCs', () => {
  const first = transformSorianaStock('11|000123||||9\n11|000123||||12\n', [], reduceTwo);
  const source = '7;10.00;000123;011;A\n10;12.00;000123;011;B\n';
  const second = transformSorianaStock(source, [], reduceTwo, 0, first.outputSnapshot, undefined, customLayout, '11');
  assert.equal(second.inputFingerprint, first.outputFingerprint);
  assert.equal(second.rowsAlreadyAdjusted, 2);
  assert.equal(second.output, source);
  const reordered = source.split('\n').reverse().join('\n');
  const third = transformSorianaStock(reordered, [], reduceTwo, 0, second.outputSnapshot, undefined, customLayout, '011');
  assert.equal(third.rowsAlreadyAdjusted, 2);
  assert.equal(third.output, reordered);
  const fresh = source.replace('7;', '9;');
  const restocked = transformSorianaStock(fresh, [], reduceTwo, 0, third.outputSnapshot, undefined, customLayout, '11');
  assert.equal(restocked.output, source);
  assert.equal(restocked.rowsChanged, 1);
  assert.equal(restocked.rowsAlreadyAdjusted, 1);
});

test('a malformed row outside the target scope or a shop differing from the file name blocks the entire output', () => {
  const parse = (suffix: string, expected?: string) => transformSorianaStock(
    '8;9.00;000123;11;A\n' + suffix, [], reduceTwo, 5, null, undefined, customLayout, expected);
  assert.throws(() => parse('3;9.00;000124;12;B', '0011'), /fila 2 .*tienda 12 .*tienda 0011/);
  assert.throws(() => parse('3;9.00;000124;12;B', 'ABC'), /nombre del archivo/);
  assert.throws(() => parse('3;9.00;000124;12'), /fila 2 .*4 columnas .*5/);
  assert.throws(() => parse('unknown;9.00;000124;12;B'), /stock de la fila 2, columna 1/);
  assert.throws(() => parse('-1;9.00;000124;12;B'), /stock/);
  assert.throws(() => parse('3;9.00;;12;B'), /Falta/);
  assert.throws(() => parse('3;9.00;000124;not-a-shop;B'), /ID de tienda/);
  assert.throws(() => parse('3;"9;000124";12;B'), /comillas/);
  assert.throws(() => parse('3;9.00;000124;12;\uFFFD'), /UTF-8/);
  assert.throws(() => parse('3;9.00;000124;12;\0'), /UTF-8/);
});

test('wrong header mapping, overlapping columns, invalid positions and delimiters are refused', () => {
  const source = 'app_shop_id,upc,price,stock\n11,000123,30,9\n';
  const layout = { ...DEFAULT_STOCK_LAYOUT, delimiter: ',', columnCount: 4, stockColumn: 4 };
  const parse = (value: typeof layout) => transformSorianaStock(source, [], reduceTwo, 3, null, undefined, value);
  assert.equal(parse(layout).output, source.replace(',30,9', ',30,7'));
  assert.throws(() => parse({ ...layout, stockColumn: 3 }), /encabezado/);
  assert.throws(() => parse({ ...layout, stockColumn: 2 }), /distintas/);
  assert.throws(() => parse({ ...layout, shopColumn: 0 }), /columna/);
  assert.throws(() => parse({ ...layout, upcColumn: 5 }), /columna/);
  assert.throws(() => parse({ ...layout, delimiter: '||' }), /Separador/);
  assert.throws(() => parse({ ...layout, columnCount: 101 }), /100/);
  assert.throws(() => parse({ ...layout, delimiter: '|' }), /esperaban 4/);
  assert.throws(() => transformSorianaStock(source, [], reduceTwo, 3), /sixth/);
});

test('strict standard previews validate every row while the old Soriana call preserves untargeted stock', () => {
  const source = 'app_shop_id|upc|a|b|c|stock\n11|001||||5\n12|002||||N/A\n';
  assert.equal(transformSorianaStock(source, [], reduceTwo).output, source.replace('||||5', '||||3'));
  assert.throws(() => transformSorianaStock(source, [], reduceTwo, 5, null, undefined, DEFAULT_STOCK_LAYOUT), /stock de la fila 3/);
  assert.throws(() => transformSorianaStock(source.replace('|stock', '|price'), [], reduceTwo), /ending in stock/);
  assert.throws(() => transformSorianaStock(source.split('\n')[0], [], reduceTwo, 5, null, undefined, DEFAULT_STOCK_LAYOUT), /al menos un producto/);
});
