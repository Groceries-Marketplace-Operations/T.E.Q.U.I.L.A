import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import * as Excel from 'exceljs';
import { ExportRow, storeMonitorWorkbook } from '../src/integrations/store-monitor-export';

const cut = new Date('2026-12-25T05:45:00Z');
const sample: ExportRow = {
  country: 'MX', brandId: '9000000000000000001', brandName: 'Marca de prueba', shopId: '9000000000000000099',
  appShopId: '00012', state: 'open', reason: 'biz_open', name: '=1+1', city: 'Ciudad de prueba',
  code: null, poolName: 'Grupo de prueba', recordedAt: new Date('2026-12-25T04:18:09Z'),
};

async function read(rows: readonly ExportRow[]) {
  const book = new Excel.Workbook();
  await book.xlsx.load(await storeMonitorWorkbook(rows, cut, 8) as never);
  return book.worksheets[0];
}

test('monitor preserves order, literal text, identifiers and CDMX dates across midnight', async () => {
  const sheet = await read([
    { ...sample, source: 'auto_open' },
    { ...sample, shopId: '9000000000000000002', state: 'closed', reason: 'biz_closed', source: 'monitor' },
    { ...sample, shopId: '3', state: 'protected', reason: 'cr', recordedAt: null },
    { ...sample, shopId: '4', state: 'unknown', reason: 'auth', code: '00101' },
  ]);
  assert.equal(sheet.autoFilter, 'A2:M6');
  assert.equal(sheet.getCell('M3').text, 'Auto Open');
  assert.equal(sheet.getCell('M4').text, 'Monitor de tiendas');
  assert.equal(sheet.views[0].state, 'frozen');
  assert.equal(sheet.views[0].ySplit, 2);
  assert.equal(sheet.views[0].xSplit, 2);
  assert.match(sheet.getCell('C1').text, /24\/12\/2026.*23:45:00 CDMX/);
  assert.match(sheet.getCell('E1').text, /8 h.*4 tiendas/);
  assert.equal(sheet.getCell('B3').type, Excel.ValueType.String);
  assert.equal(sheet.getCell('B3').value, '=1+1');
  assert.match(sheet.getCell('E2').text, /CDMX/);
  assert.deepEqual(sheet.getCell('E3').value, new Date('2026-12-24T22:18:09Z'));
  assert.equal(sheet.getCell('E5').value, null);
  for (const [address, expected] of Object.entries({
    H3: sample.shopId, I3: sample.appShopId, J3: sample.brandId, H4: '9000000000000000002', L6: '00101',
  })) {
    assert.equal(sheet.getCell(address).value, expected);
    assert.equal(sheet.getCell(address).numFmt, '@');
  }
  assert.deepEqual([3, 4, 5, 6].map(i => sheet.getCell('C' + i).value),
    ['Abierta', 'Cerrada', 'Protegida', 'Sin confirmar']);
  assert.match(sheet.getCell('D5').text, /CR/);
  assert.match(sheet.getCell('D6').text, /autenticación/);
});

test('Excel separates rejected openings from verified closures, retaining the provider code', async () => {
  const sheet = await read([
    { ...sample, state: 'closed', reason: 'opening_rejected', code: '11040' },
    { ...sample, state: 'closed', reason: 'biz_closed' },
  ]);
  assert.equal(sheet.getCell('C3').value, 'Cerrada');
  assert.match(sheet.getCell('D3').text, /rechazó la apertura/);
  assert.equal(sheet.getCell('L3').value, '11040');
  assert.match(sheet.getCell('D4').text, /confirmó/);
});

test('an empty monitor export still provides headers and the time window', async () => {
  const sheet = await read([]);
  assert.equal(sheet.rowCount, 2);
  assert.equal(sheet.autoFilter, 'A2:M2');
  assert.match(sheet.getCell('E1').text, /8 h.*0 tiendas/);
  assert.equal(sheet.getCell('H2').value, 'Shop ID');
});
