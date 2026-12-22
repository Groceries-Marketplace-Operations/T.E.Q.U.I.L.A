import { Logger } from '@nestjs/common';
import { randomUUID } from 'crypto';
import { mkdir } from 'fs/promises';
import { join } from 'path';
import * as Exceljs from 'exceljs';
import { unambiguousShopMappings, verifiedShopBrand } from '../../shops/didi-shop-brand';
import { registerHandler, HandlerContext } from '../handler.processor';
import {
  DIDI_BASE,
  BATCH_SIZE,
  COOLDOWN_BATCH_MS,
  fetchShopIdMap,
  fetchWithEndpointContext,
  parseJsonKeepingIds,
  getAuthToken,
  sleep,
} from './didi-food.util';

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

function formatSchedule(bizDayTime: { biz_day: number[]; biz_time: { begin: string; end: string }[] }[]): ScheduleByDay {
  const s: ScheduleByDay = { monday: '', tuesday: '', wednesday: '', thursday: '', friday: '', saturday: '', sunday: '' };
  for (const period of bizDayTime ?? []) {
    const hours = (period.biz_time ?? []).map(t => `${t.begin}-${t.end}`).join(', ');
    for (const dayNum of period.biz_day ?? []) {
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
  ctx.addNote(`Fetching shop list for ${brand.brandName}…`);
  const directory = await fetchShopIdMap(appId, appSecret, undefined, { maxRateLimitRetries: 3 });
  const shops = unambiguousShopMappings(directory);
  let unverified = directory.size - shops.length;
  let otherBrands = 0;
  ctx.addNote(`${directory.size} tiendas en la aplicación. Verificando la marca de cada tienda…`);

  // ── 2. Fetch details in batches ───────────────────────────────────────────
  const rows: (string | number)[][] = [];
  const detailedShops: Parameters<HandlerContext['syncBrandShops']>[0] = [];
  const totalBatches = Math.ceil(shops.length / BATCH_SIZE);

  for (let bi = 0; bi < totalBatches; bi++) {
    const batch = shops.slice(bi * BATCH_SIZE, (bi + 1) * BATCH_SIZE);

    // Get auth tokens concurrently
    const tokenResults = await Promise.allSettled(
      batch.map(s => getAuthToken(appId, appSecret, s.appShopId)),
    );

    // Get shop details concurrently
    const detailResults = await Promise.allSettled(
      tokenResults.map(async (tr, i) => {
        if (tr.status === 'rejected') throw tr.reason;
        const endpoint = 'GET /v1/shop/shop/detail';
        const res = await fetchWithEndpointContext(
          endpoint,
          `${DIDI_BASE}/v1/shop/shop/detail?auth_token=${encodeURIComponent(tr.value)}`,
        );
        if (!res.ok) throw new Error(`DiDi shop detail HTTP error: ${res.status}`);
        return parseJsonKeepingIds(await res.text());
      }),
    );

    for (let i = 0; i < batch.length; i++) {
      const shop = batch[i];
      const dr = detailResults[i];
      if (dr.status === 'rejected' || dr.value?.errno !== 0 || !dr.value?.data) {
        unverified++;
        const reason = dr.status === 'rejected' ? (dr.reason as Error).message : `errno=${dr.value?.errno} ${dr.value?.errmsg}`;
        logger.warn(`Detail failed for ${shop.appShopId}: ${reason}`);
        ctx.addNote(`⚠ ${shop.appShopId}: ${reason}`);
        continue;
      }
      const d = dr.value.data;
      const brandId = verifiedShopBrand(shop, d);
      if (!brandId) {
        unverified++;
        continue;
      }
      if (brandId !== brand.brandId) {
        otherBrands++;
        continue;
      }
      const sched = formatSchedule(d.biz_day_time ?? []);
      detailedShops.push({
        brandId,
        ...(typeof d.name === 'string' && d.name.trim() ? { name: d.name } : {}),
        shopId: shop.shopId,
        appShopId: shop.appShopId,
        city: d.city_name ?? d.city ?? '',
        latitude: d.lat ?? undefined,
        longitude: d.lng ?? undefined,
      });
      rows.push([
        shop.shopId, shop.appShopId,
        d.name ?? '', d.addr ?? '', d.poi_name ?? '',
        d.city_name ?? d.city ?? '',
        d.lat ?? '', d.lng ?? '',
        kaType, category,
        sched.monday, sched.tuesday, sched.wednesday, sched.thursday,
        sched.friday, sched.saturday, sched.sunday,
      ]);
    }

    logger.log(`Batch ${bi + 1}/${totalBatches} done (${rows.length} rows so far)`);
    if (bi < totalBatches - 1) await sleep(COOLDOWN_BATCH_MS);
  }

  ctx.addNote(`${rows.length} tiendas de ${brand.brandName}. Omitidas por otra marca: ${otherBrands}. Sin verificar: ${unverified}.`);
  if (directory.size > 0 && !rows.length && unverified) {
    throw new Error('No se pudo confirmar ninguna tienda de esta marca. Revisa los detalles de DiDi antes de volver a intentar.');
  }

  let sync = { total: 0, created: 0, updated: 0 };
  if (detailedShops.length > 0) {
    try {
      sync = await ctx.syncBrandShops(detailedShops);
      ctx.addNote(`${sync.total} tiendas sincronizadas en la marca (${sync.created} nuevas, ${sync.updated} actualizadas).`);
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      logger.warn(`Detailed local shop synchronization failed; export will continue: ${reason}`);
      ctx.addNote('⚠ No se pudo actualizar el inventario local. El reporte sigue disponible.');
    }
  }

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
  ctx.addNote(`✅ ${rows.length} tiendas exportadas`);

  return {
    fileKey: filename,
    totalShops: rows.length,
    otherBrands,
    unverified,
    storedShops: sync.total,
    createdShops: sync.created,
    updatedShops: sync.updated,
    brand: brand.brandName,
  };
}

registerHandler('export_shop_list', exportShopList);
