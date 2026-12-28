import { Logger } from '@nestjs/common';
import { randomUUID } from 'crypto';
import { mkdir } from 'fs/promises';
import { join } from 'path';
import * as Exceljs from 'exceljs';
import { unambiguousShopMappings, verifiedShopBrand } from '../../shops/didi-shop-brand';
import { registerHandler, HandlerContext } from '../handler.processor';
import { readStoreDetails } from '../../shops/read-store-details';
import { fetchShopIdMap } from './didi-food.util';

const logger = new Logger('export_shop_list');

const HEADERS = [
  'Shop ID', 'App Shop ID', 'Nombre', 'Address', 'POI Name',
  'Ciudad', 'Latitud', 'Longitud', 'KA Type', 'Operations Category',
  'Horario Monday', 'Horario Tuesday', 'Horario Wednesday',
  'Horario Thursday', 'Horario Friday', 'Horario Saturday', 'Horario Sunday',
];

const DAY_MAP: Record<number, keyof ScheduleByDay> = {
  1: 'monday', 2: 'tuesday', 3: 'wednesday', 4: 'thursday',
  5: 'friday', 6: 'saturday', 7: 'sunday',
};

interface ScheduleByDay {
  monday: string; tuesday: string; wednesday: string; thursday: string;
  friday: string; saturday: string; sunday: string;
}

function text(value: unknown): string | undefined {
  return typeof value === 'string' ? value.trim() || undefined : undefined;
}

function coordinate(value: unknown, limit: number): number | string | undefined {
  const raw = typeof value === 'number' ? value : text(value);
  if (raw === undefined || !Number.isFinite(Number(raw)) || Math.abs(Number(raw)) > limit) return undefined;
  return raw;
}

function formatSchedule(bizDayTime: unknown): ScheduleByDay {
  const s: ScheduleByDay = { monday: '', tuesday: '', wednesday: '', thursday: '', friday: '', saturday: '', sunday: '' };
  if (!Array.isArray(bizDayTime)) return s;
  for (const period of bizDayTime) {
    if (!Array.isArray(period?.biz_time) || !Array.isArray(period.biz_day)) continue;
    const hours = period.biz_time
      .filter((t: unknown) => t && typeof t === 'object' && 'begin' in t && 'end' in t)
      .map((t: { begin: string; end: string }) => `${t.begin}-${t.end}`).join(', ');
    for (const dayNum of period.biz_day) {
      const key = DAY_MAP[dayNum];
      if (key) s[key] = s[key] ? `${s[key]}; ${hours}` : hours;
    }
  }
  return s;
}

export async function exportShopList(ctx: HandlerContext): Promise<unknown> {
  const { brand } = ctx;
  if (!brand) throw new Error('Task has no brand linked');
  if (!brand.application) throw new Error(`Brand ${brand.brandName} has no linked application`);

  const { appId, appSecret } = brand.application;
  const kaType = brand.kaType ?? '';
  const category = brand.category ?? '';

  // ── 1. Fetch shop list ────────────────────────────────────────────────────
  ctx.addNote(`Consultando el listado de tiendas de ${brand.brandName}…`);
  const directory = await fetchShopIdMap(appId, appSecret, undefined, {
    strictInventory: true,
    maxRateLimitRetries: 2,
  });
  const shops = unambiguousShopMappings(directory);
  const ambiguous = directory.size - shops.length;
  ctx.addNote(`${directory.size} tiendas en la aplicación. Verificando la marca de cada tienda…`);

  // ── 2. Verify ownership in shared applications using store details ─────────
  const scan = await readStoreDetails(appId, appSecret, shops);
  const rows: (string | number)[][] = [];
  const detailedShops: Parameters<HandlerContext['syncBrandShops']>[0] = [];
  let invalidBrand = 0;
  let otherBrands = 0;
  for (const { shop, detail } of scan.details) {
    const brandId = verifiedShopBrand(shop, detail);
    if (!brandId) {
      invalidBrand++;
      continue;
    }
    if (brandId !== brand.brandId) {
      otherBrands++;
      continue;
    }
    const sched = formatSchedule(detail.biz_day_time);
    const name = text(detail.name);
    const city = text(detail.city_name) ?? text(detail.city);
    const address = text(detail.addr);
    const latitude = coordinate(detail.lat, 90);
    const longitude = coordinate(detail.lng, 180);
    detailedShops.push({ ...shop, brandId, name, city, address, latitude, longitude });
    rows.push([
      shop.shopId, shop.appShopId,
      name ?? '', address ?? '', text(detail.poi_name) ?? '',
      city ?? '', latitude ?? '', longitude ?? '',
      kaType, category,
      sched.monday, sched.tuesday, sched.wednesday, sched.thursday,
      sched.friday, sched.saturday, sched.sunday,
    ]);
  }

  const unverified = ambiguous + scan.failures + invalidBrand;
  ctx.addNote(`${rows.length} tiendas de ${brand.brandName}. Omitidas por otra marca: ${otherBrands}. Sin verificar: ${unverified}.`);
  if (scan.rateLimited || scan.recovered) {
    ctx.addNote(`Tiendas con límite de solicitudes de DiDi: ${scan.rateLimited}. Recuperadas tras reintentar: ${scan.recovered}.`);
  }
  if (unverified) {
    ctx.addNote(`Códigos de tienda ambiguos: ${ambiguous}. Identidad o marca sin confirmar: ${invalidBrand}. `
      + `Consultas fallidas: ${scan.failures}, de las cuales ${scan.authorizationFailures} fueron por autorización.`);
  }
  if (directory.size > 0 && !rows.length && unverified) {
    throw new Error('No se pudo confirmar ninguna tienda de esta marca. Revisa los detalles de DiDi antes de volver a intentar.');
  }

  let sync = { total: 0, created: 0, updated: 0 };
  if (detailedShops.length > 0) {
    try {
      sync = await ctx.syncBrandShops(detailedShops);
      ctx.addNote(`${sync.total} tiendas sincronizadas en la marca (${sync.created} nuevas, ${sync.updated} actualizadas).`);
    } catch {
      logger.warn('Local shop synchronization failed. The export will continue.');
    }
  }
  const syncFailed = sync.total !== detailedShops.length;
  if (syncFailed) ctx.addNote('⚠ No se pudo actualizar todo el inventario local. El reporte sigue disponible.');
  const partial = unverified > 0 || syncFailed;

  // ── 3. Build .xlsx ────────────────────────────────────────────────────────
  const wb = new Exceljs.Workbook();
  const ws = wb.addWorksheet('Tiendas');

  const headerRow = ws.addRow(HEADERS);
  headerRow.font = { bold: true, color: { argb: 'FFFFFFFF' } };
  headerRow.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFFF6B00' } };
  headerRow.alignment = { vertical: 'middle' };

  // Force text format on Shop ID (col 1) and App Shop ID (col 2) to prevent numeric conversion
  ws.getColumn(1).numFmt = '@';
  ws.getColumn(2).numFmt = '@';

  for (const row of rows) ws.addRow(row);

  ws.views = [{ state: 'frozen', ySplit: 1 }];
  ws.columns.forEach(col => {
    let maxLen = 10;
    col.eachCell?.({ includeEmpty: false }, cell => {
      const len = String(cell.value ?? '').length;
      if (len > maxLen) maxLen = len;
    });
    col.width = Math.min(maxLen + 2, 50);
  });

  // ── 4. Save to disk ───────────────────────────────────────────────────────
  const exportsDir = join(process.cwd(), 'uploads', 'exports');
  await mkdir(exportsDir, { recursive: true });
  const filename = `shops-${randomUUID()}.xlsx`;
  await wb.xlsx.writeFile(join(exportsDir, filename));

  logger.log(`Saved: ${filename} (${rows.length} rows)`);
  ctx.addNote(`${partial ? '⚠ Resultado parcial' : '✅ Exportación completa'} · ${rows.length} tiendas exportadas`);

  return {
    fileKey: filename,
    totalShops: rows.length,
    otherBrands,
    unverified,
    ambiguous,
    invalidBrand,
    detailFailures: scan.failures,
    rateLimited: scan.rateLimited,
    recovered: scan.recovered,
    authorizationFailures: scan.authorizationFailures,
    syncFailed,
    partial,
    storedShops: sync.total,
    createdShops: sync.created,
    updatedShops: sync.updated,
    brand: brand.brandName,
  };
}

registerHandler('export_shop_list', exportShopList);
