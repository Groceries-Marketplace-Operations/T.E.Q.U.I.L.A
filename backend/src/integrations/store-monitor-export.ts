import { Writable } from 'node:stream';
import { setImmediate as yieldToIO } from 'node:timers/promises';

export interface ExportRow {
  source?: 'monitor' | 'auto_open' | null;
  country: string;
  brandId: string;
  brandName: string;
  shopId: string;
  appShopId: string;
  state: string;
  reason: string;
  name: string | null;
  city: string | null;
  code: string | null;
  poolName: string | null;
  recordedAt: Date | null;
}

const states: Record<string, [string, string, string]> = {
  open: ['Abierta', 'FF006B4F', 'FFE0F5EA'],
  closed: ['Cerrada', 'FFAC2331', 'FFFCE5E7'],
  protected: ['Protegida', 'FF935000', 'FFFFEFCC'],
  unknown: ['Sin confirmar', 'FF3D5066', 'FFEAF0F6'],
};

const reasons: Record<string, string> = {
  biz_open: 'DiDi confirmó que estaba abierta',
  biz_closed: 'DiDi confirmó que estaba cerrada',
  opening_rejected: 'DiDi rechazó la apertura. Cierre inferido.',
  emergency: 'Emergencia activa',
  cr: 'Protección de CR activa',
  stale: 'Registro fuera de la ventana elegida',
  inactive: 'Sin consulta disponible',
  missing: 'Sin registro de estado',
  pending: 'Verificación pendiente',
  previous_cr: 'Última apertura omitida por CR',
  previous_emergency: 'Última apertura omitida por emergencia',
  configuration: 'Revisar configuración de la aplicación',
  auth: 'Falló la autenticación',
  verify_auth: 'Falló la autenticación al verificar',
  auth_cooldown: 'Autenticación en pausa',
  guard: 'Falló el control previo a la apertura',
  request: 'Falló la solicitud de apertura',
  identity: 'Los identificadores de tienda no coinciden',
  unknown_status: 'DiDi devolvió un estado desconocido',
  detail: 'No se pudo consultar el estado en DiDi',
  no_ack: 'DiDi no confirmó la solicitud de apertura',
  unverified: 'No se pudo verificar el estado',
};

const cdmx = new Intl.DateTimeFormat('es-MX', {
  timeZone: 'America/Mexico_City', hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit',
  hour: '2-digit', minute: '2-digit', second: '2-digit',
});

// Excel stores wall time without a time zone. Keep a real date for sorting and filtering.
function excelDate(date: Date) {
  const parts: Record<string, number> = {};
  for (const { type, value } of cdmx.formatToParts(date)) {
    if (type !== 'literal') parts[type] = Number(value);
  }
  return new Date(Date.UTC(parts.year, parts.month - 1, parts.day, parts.hour, parts.minute, parts.second));
}

export async function storeMonitorWorkbook(rows: readonly ExportRow[], asOf: Date, hours: number): Promise<Buffer> {
  const Excel = await import('exceljs');
  const chunks: Buffer[] = [];
  const stream = new Writable({ write(data: Buffer, _, done) { chunks.push(data); done(); } });
  const book = new Excel.stream.xlsx.WorkbookWriter({ stream, useStyles: true, useSharedStrings: false });
  const sheet = book.addWorksheet('Monitor de tiendas', {
    views: [{ state: 'frozen', xSplit: 2, ySplit: 2, showGridLines: false }],
  });
  const columns: [string, number][] = [
    ['Marca', 30], ['Tienda', 42], ['Estado', 19], ['Motivo', 47], ['Último registro (CDMX)', 27],
    ['País', 11], ['Ciudad', 25], ['Shop ID', 25], ['App Shop ID', 21], ['Brand ID', 25],
    ['Grupo de Auto Open', 32], ['Código', 16], ['Fuente del registro', 25],
  ];
  sheet.columns = columns.map(([, width], i) => ({
    width, style: { numFmt: i === 4 ? 'dd/mm/yyyy hh:mm:ss' : '@', alignment: { vertical: 'middle', indent: 1 } },
  }));
  const info = sheet.addRow([
    'Tequila   /   Monitor de tiendas', null, 'Corte · ' + cdmx.format(asOf) + ' CDMX', null,
    'Ventana de ' + hours + ' h   ·   ' + rows.length + (rows.length === 1 ? ' tienda' : ' tiendas'), null, null,
    'Cerrada incluye aperturas rechazadas. Consulta el motivo de cada tienda.',
  ]);
  for (const range of ['A1:B1', 'C1:D1', 'E1:G1', 'H1:M1']) sheet.mergeCells(range);
  info.height = 30;
  info.font = { bold: true, color: { argb: 'FF173349' } };
  info.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFEAF1F6' } };
  info.commit();

  const header = sheet.addRow(columns.map(([label]) => label));
  header.height = 25;
  header.font = { bold: true, color: { argb: 'FFFFFFFF' } };
  header.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF173349' } };
  sheet.autoFilter = 'A2:M' + (rows.length + 2);
  header.commit();

  for (const [index, item] of rows.entries()) {
    const [label, color, background] = states[item.state] ?? states.unknown;
    const row = sheet.addRow([
      item.brandName, item.name, label, reasons[item.reason] ?? reasons.unverified,
      item.recordedAt ? excelDate(item.recordedAt) : null, item.country, item.city,
      item.shopId, item.appShopId, item.brandId, item.poolName, item.code,
      item.source === 'monitor' ? 'Monitor de tiendas' : item.source === 'auto_open' ? 'Auto Open' : null,
    ]);
    row.height = 21;
    if (index % 2) row.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFF5F8FA' } };
    const state = row.getCell(3);
    state.font = { bold: true, color: { argb: color } };
    state.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: background } };
    row.commit();
    if (index % 500 === 499) await yieldToIO();
  }
  sheet.commit();
  await book.commit();
  return Buffer.concat(chunks);
}
