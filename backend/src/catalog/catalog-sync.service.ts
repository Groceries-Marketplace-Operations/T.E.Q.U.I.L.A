import { ConflictException, Injectable, Logger, NotFoundException, Optional } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { StoreFreshnessService, Observation } from './store-freshness.service';
import { deprioritizeJobs, pools } from '../prisma/pool-control';
import { ConfigService } from '@nestjs/config';
import { Prisma } from '@prisma/client';
import { decrypt } from '../common/crypto.util';
import { lockShopDownloadScope, unambiguousShopMappings, verifiedShopBrand } from '../shops/didi-shop-brand';
import { withAtomicShopMappingSync } from '../shops/shop-sync.util';
import { PrismaService } from '../prisma/prisma.service';
import { downloadMenu } from '../integrations/auto-turn-off-api.util';
import { storeEmergencyLiveWhere } from '../integrations/store-emergency-status';
import { fetchShopIdMap, getAuthToken } from '../queue/handlers/didi-food.util';
import { readStoreDetails } from '../shops/read-store-details';
import { inventoryCoordinate, planStoreUpdates } from '../shops/inventory-write-plan';

export interface CatalogMenuItem {
  name: string;
  upc: string | null;
  appItemId: string;
  imageUrl: string | null;
}

interface CatalogShopDetail {
  shopId: string;
  appShopId: string;
  brandId: string | null;
  name: string | null;
  city: string | null;
  address: string | null;
  latitude: string | null;
  longitude: string | null;
}

interface ScanCounts {
  rateLimited: number;
  recovered: number;
  authorizationFailures: number;
  unverified: number;
}

interface ApplicationShopDetails extends ScanCounts {
  observations: Map<string, Observation>;
  startedAt: Date;
  details: CatalogShopDetail[];
  totalMappings: number;
  failures: number;
}

// Owned by one job only. The processor visits brands in application order, so
// retaining just the current application bounds memory and prevents stale reruns.
export interface StoreFetchSession {
  last?: { applicationId: string; appId: string; scan: ApplicationShopDetails };
  failedList?: { applicationId: string; appId: string; message: string };
}

export interface LinkedBrandStoresResult extends Partial<ScanCounts> {
  source: 'didi' | 'local';
  totalShops: number;
  created: number;
  updated: number;
  skipped: number;
  detailFailures: number;
  otherBrands?: number;
  missingLocal?: number;
  conflicts?: number;
  inventoryMissing?: true;
}

const MIRROR_PLACEHOLDER = 'LOCAL_ONLY_NO_PRODUCTION_SECRET';

function duplicateKeys(keys: Iterable<string>) {
  const seen = new Set<string>();
  const duplicates = new Set<string>();
  for (const key of keys) {
    if (seen.has(key.trim())) duplicates.add(key.trim());
    seen.add(key.trim());
  }
  return duplicates;
}

type ContinuationCheck = () => Promise<void> | void;

function textValue(value: unknown): string {
  if (typeof value === 'string' || typeof value === 'number') return String(value).trim();
  if (!value || typeof value !== 'object') return '';
  const record = value as Record<string, unknown>;
  for (const key of ['default', 'es_MX', 'es_CO', 'es_CR', 'es', 'name', 'value']) {
    const nested = record[key];
    if (typeof nested === 'string' && nested.trim()) return nested.trim();
  }
  return '';
}

function imageUrlValue(value: unknown): string | null {
  const raw = textValue(value);
  if (!raw) return null;
  try {
    const url = new URL(raw);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
    // DiDi commonly returns HTTP image URLs. Normalize them so production
    // pages served over HTTPS do not block the thumbnails as mixed content.
    if (url.protocol === 'http:') url.protocol = 'https:';
    return url.href;
  } catch {
    return null;
  }
}

export function inferShopCity(detail: Record<string, unknown>): string | null {
  const poi = detail.poi_name && typeof detail.poi_name === 'object'
    ? detail.poi_name as Record<string, unknown>
    : {};
  const direct = textValue(detail.city_name ?? detail.city ?? poi.city_name ?? poi.city);
  if (direct) return direct;

  const location = textValue(detail.poi_name ?? detail.addr);
  const segments = location.split(',').map(segment => segment.trim()).filter(Boolean);
  for (const segment of [...segments].reverse()) {
    const postalCity = /^\d{4,6}\s+(.+)$/u.exec(segment);
    if (postalCity?.[1]) return postalCity[1].trim();
  }
  const countryNames = /^(mexico|méxico|colombia|costa rica|cr|mx|co)$/iu;
  const fallback = [...segments].reverse().find(segment => !countryNames.test(segment));
  return fallback && fallback.length <= 80 ? fallback : null;
}

export function normalizeMenuItems(items: Array<Record<string, unknown>>): CatalogMenuItem[] {
  const unique = new Map<string, CatalogMenuItem>();
  for (const item of items) {
    const appItemId = textValue(item.app_item_id ?? item.appItemId ?? item.ext_id);
    if (!appItemId) continue;
    const name = textValue(item.name ?? item.item_name ?? item.app_item_name) || appItemId;
    const upc = textValue(item.upc ?? item.barcode ?? item.item_barcode) || null;
    const imageUrl = imageUrlValue(item.head_img ?? item.image_url ?? item.imageUrl);
    const previous = unique.get(appItemId);
    unique.set(appItemId, {
      appItemId,
      name,
      upc,
      imageUrl: imageUrl ?? previous?.imageUrl ?? null,
    });
  }
  return [...unique.values()];
}

export function selectMenuSampleShops<T extends { city: string | null; shopId: string }>(
  shops: T[],
  perCity = 2,
  withoutCity = 20,
): T[] {
  const byCity = new Map<string, T[]>();
  for (const shop of shops) {
    const cityKey = shop.city?.trim().toLocaleLowerCase() || '__unknown__';
    const cityShops = byCity.get(cityKey) ?? [];
    const sampleLimit = cityKey === '__unknown__' ? withoutCity : perCity;
    if (cityShops.length < sampleLimit) cityShops.push(shop);
    byCity.set(cityKey, cityShops);
  }
  return [...byCity.values()].flat();
}

@Injectable()
export class CatalogSyncService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly config: ConfigService,
    @Optional() private readonly freshness?: StoreFreshnessService,
  ) {}

  // One-off imports must not perform the scheduler's cross-brand reconciliation.
  async fetchLinkedBrandStores(brandId: string, applicationId: string): Promise<LinkedBrandStoresResult> {
    const brand = await this.prisma.brand.findUnique({
      where: { id: brandId },
      select: {
        id: true, country: true, brandId: true, deletedAt: true,
        application: { select: { id: true, country: true, appId: true, appSecret: true, deletedAt: true } },
      },
    });
    if (!brand || brand.deletedAt) throw new NotFoundException('Brand not found');
    const app = brand.application;
    if (!app || app.id !== applicationId || app.deletedAt || app.country !== brand.country) {
      throw new ConflictException('The application is no longer linked or is not available in this country');
    }
    await this.assertApplicationHasNoLiveEmergency(applicationId);
    const local = (this.config.get<string>('NODE_ENV') || process.env.NODE_ENV) === 'development';
    if (local !== (app.appSecret === MIRROR_PLACEHOLDER)) {
      throw new ConflictException('Store fetch is unavailable for these credentials in this environment');
    }
    const source = local ? 'local' : 'didi';
    const result = local
      ? await this.localBrandDetails(applicationId, brand.brandId)
      : await this.fetchApplicationShopDetails(applicationId, app.appId, this.decryptSecret(app.appSecret));
    const duplicateStores = duplicateKeys(result.details.map(shop => shop.shopId));
    const duplicateCodes = duplicateKeys(result.details.map(shop => shop.appShopId));
    const shops = result.details.filter(shop => shop.brandId && shop.brandId === brand.brandId
      && !duplicateStores.has(shop.shopId.trim()) && !duplicateCodes.has(shop.appShopId.trim()));

    // Do not hold database locks during the remote fetch. Revalidate and lock
    // the exact pair before publishing so a stale job cannot follow a relink.
    return this.prisma.$transaction(async tx => {
      await lockShopDownloadScope(tx, brand, app);
      await this.assertApplicationHasNoLiveEmergency(applicationId, tx);
      if (local && !result.totalMappings) {
        const totalShops = await tx.shop.count({
          where: { brandId, deletedAt: null, brand: { applicationId, deletedAt: null } },
        });
        return { source, totalShops, created: 0, updated: 0, skipped: 0, detailFailures: 0, inventoryMissing: true as const };
      }
      const saved = await this.saveLinkedStores(tx, brandId, shops);
      if ('unverified' in result) {
        const totalLocal = await tx.shop.count({
          where: { brandId, deletedAt: null, brand: { applicationId, deletedAt: null } },
        });
        const conflicts = shops.length - saved.totalShops;
        const otherBrands = result.details.length - shops.length;
        if (this.freshness) {
          const active = await tx.shop.findMany({
            where: { brandId, deletedAt: null }, select: { shopId: true, appShopId: true },
          });
          await this.freshness.record(tx, { ...brand, application: app }, active, result.observations, result.startedAt);
        }
        return {
          source, ...saved, skipped: otherBrands + conflicts, conflicts, otherBrands,
          detailFailures: result.failures, unverified: result.unverified,
          rateLimited: result.rateLimited, recovered: result.recovered,
          authorizationFailures: result.authorizationFailures,
          missingLocal: Math.max(0, totalLocal - saved.totalShops),
        };
      }
      return {
        source, ...saved, skipped: result.totalMappings - result.failures - saved.totalShops,
        detailFailures: result.failures,
      };
    }, { timeout: 30_000 });
  }

  private async localBrandDetails(applicationId: string, brandId: string) {
    const inventory = await this.prisma.applicationShopInventoryShop.findMany({
      where: { inventory: { applicationId }, brandExternalId: brandId },
      select: { shopId: true, appShopId: true, shopName: true, brandExternalId: true, city: true, address: true },
    });
    return {
      details: inventory.map(({ shopName, brandExternalId, ...shop }) => ({
        ...shop, name: shopName, brandId: brandExternalId, latitude: null, longitude: null,
      })),
      totalMappings: inventory.length, failures: 0,
    };
  }

  private async saveLinkedStores(tx: Prisma.TransactionClient, brandId: string, shops: CatalogShopDetail[], existingOnly = false) {
    const rows = shops.filter(shop => shop.shopId.trim() && shop.appShopId.trim());
    if (!rows.length) return { totalShops: 0, created: 0, updated: 0 };

    // Both the global shop_id and the (brand, app_shop_id) key are unique.
    // Races and soft-deleted IDs are harmless conflicts, never upsert targets.
    const { count: created } = existingOnly ? { count: 0 } : await tx.shop.createMany({
      data: rows.map(shop => ({ ...shop, brandId, status: 'integrated' as const })),
      skipDuplicates: true,
    });
    const updated = await tx.$executeRaw`
      UPDATE shop s SET name = COALESCE(r.name, s.name), city = COALESCE(r.city, s.city),
        address = COALESCE(r.address, s.address), latitude = COALESCE(r.latitude, s.latitude),
        longitude = COALESCE(r.longitude, s.longitude), updated_at = NOW()
      FROM jsonb_to_recordset(${JSON.stringify(rows)}::jsonb) AS r(
        "shopId" text, "appShopId" text, name text, city text, address text,
        latitude numeric(9,6), longitude numeric(9,6))
      WHERE s.brand_id = ${brandId}::uuid AND s.deleted_at IS NULL
        AND s.shop_id = r."shopId" AND s.app_shop_id = r."appShopId"
        AND (s.name, s.city, s.address, s.latitude, s.longitude) IS DISTINCT FROM
          (COALESCE(r.name,s.name), COALESCE(r.city,s.city), COALESCE(r.address,s.address),
           COALESCE(r.latitude,s.latitude), COALESCE(r.longitude,s.longitude))
    `;
    const pairs = new Map(rows.map(shop => [shop.shopId, shop.appShopId]));
    const published = await tx.shop.findMany({
      where: { brandId, deletedAt: null, shopId: { in: [...pairs.keys()] } },
      select: { shopId: true, appShopId: true },
    });
    const totalShops = published.filter(shop => pairs.get(shop.shopId) === shop.appShopId).length;
    return { totalShops, created, updated };
  }

  async syncBrandStores(brandId: string, ensureActive?: ContinuationCheck, session?: StoreFetchSession) {
    await ensureActive?.();
    const brand = await this.prisma.brand.findUnique({
      where: { id: brandId },
      include: { application: { select: { id: true, appId: true, appSecret: true, deletedAt: true, country: true } } },
    });
    if (!brand || brand.deletedAt) throw new NotFoundException('Brand not found');
    if (!brand.application || brand.application.deletedAt || brand.application.country !== brand.country) {
      throw new Error('Brand has no valid linked application in this country');
    }

    await this.assertApplicationHasNoLiveEmergency(brand.application.id);
    const appSecret = this.decryptSecret(brand.application.appSecret);
    const applicationShops = await this.fetchApplicationShopDetails(
      brand.application.id,
      brand.application.appId,
      appSecret,
      ensureActive,
      session,
    );
    await ensureActive?.();

    // A shared application can also return stores belonging to an unlinked
    // brand. Only a confirmed destination may move a store, never a source scan.
    const shops = applicationShops.details.filter(shop => shop.brandId === brand.brandId);
    const app = brand.application;
    const current = await this.prisma.shop.findMany({
      where: { brandId },
      select: { shopId: true, appShopId: true, deletedAt: true, name: true, address: true,
        city: true, latitude: true, longitude: true },
    });
    const { batches, unchanged } = planStoreUpdates(shops, current);
    let updated = 0;
    for (const chunk of batches) {
      await ensureActive?.();
      updated += await withAtomicShopMappingSync(this.prisma, brand.id, chunk, async ({
        tx, shops: verified, existingByShopId,
      }) => {
        await lockShopDownloadScope(tx, brand, app);
        await this.assertApplicationHasNoLiveEmergency(app.id, tx);
        for (const shop of verified) {
          const previous = existingByShopId.get(shop.shopId);
          await tx.shop.upsert({
            where: { shopId: shop.shopId },
            create: {
              shopId: shop.shopId,
              appShopId: shop.appShopId,
              name: shop.name,
              brandId: brand.id,
              city: shop.city,
              address: shop.address,
              latitude: shop.latitude,
              longitude: shop.longitude,
              status: 'integrated',
            },
            update: {
              appShopId: shop.appShopId,
              name: shop.name ?? undefined,
              brandId: brand.id,
              city: shop.city ?? undefined,
              address: shop.address ?? undefined,
              latitude: shop.latitude ?? undefined,
              longitude: shop.longitude ?? undefined,
              deletedAt: null,
              ...(previous && previous.brandId !== brand.id ? {
                menuSyncStatus: 'never',
                menuSyncedAt: null,
                menuSyncError: null,
                menuItemCount: 0,
              } : {}),
            },
          });
        }
        return existingByShopId.size;
      });
    }

    await ensureActive?.();
    // A relink or concurrent reassignment must also invalidate no-op scans.
    // Unseen local stores are retained and reported, never inferred as deleted.
    const expected = new Map(shops.map(shop => [shop.shopId, shop.appShopId]));
    const missingLocal = await this.prisma.$transaction(async tx => {
      await lockShopDownloadScope(tx, brand, app);
      await this.assertApplicationHasNoLiveEmergency(app.id, tx);
      const active = await tx.shop.findMany({
        where: { brandId, deletedAt: null }, select: { shopId: true, appShopId: true },
      });
      const matched = active.filter(row => expected.get(row.shopId) === row.appShopId).length;
      if (matched !== expected.size) throw new ConflictException('Conflicting store identifiers after synchronization');
      await this.freshness?.record(tx, { ...brand, application: app }, active, applicationShops.observations, applicationShops.startedAt);
      return active.length - matched;
    });
    return {
      brandId: brand.id,
      brandName: brand.brandName,
      totalShops: shops.length,
      created: shops.length - updated - unchanged,
      unchanged,
      updated,
      applicationShops: applicationShops.totalMappings,
      detailFailures: applicationShops.failures,
      unverified: applicationShops.unverified,
      otherBrands: applicationShops.details.length - shops.length,
      rateLimited: applicationShops.rateLimited,
      recovered: applicationShops.recovered,
      authorizationFailures: applicationShops.authorizationFailures,
      missingLocal,
    };
  }

  async syncShopMenu(shopDatabaseId: string, ensureActive?: ContinuationCheck) {
    await ensureActive?.();
    const shop = await this.prisma.shop.findUnique({
      where: { id: shopDatabaseId },
      include: {
        brand: { include: { application: { select: { appId: true, appSecret: true } } } },
      },
    });
    if (!shop || shop.deletedAt) throw new NotFoundException('Shop not found');
    if (!shop.brand.application) throw new Error(`Brand ${shop.brand.brandName} has no linked application`);

    await this.prisma.shop.update({
      where: { id: shop.id },
      data: { menuSyncStatus: 'running', menuSyncError: null },
    });

    try {
      const appSecret = this.decryptSecret(shop.brand.application.appSecret);
      const authToken = await getAuthToken(shop.brand.application.appId, appSecret, shop.appShopId);
      const menu = await downloadMenu(authToken, async () => ensureActive?.());
      await ensureActive?.();
      const itemCount = await this.replaceShopMenu(shop.id, menu.items, ensureActive);
      return {
        shopId: shop.shopId,
        appShopId: shop.appShopId,
        menuTaskId: menu.taskId,
        itemCount,
      };
    } catch (error) {
      await this.prisma.shop.update({
        where: { id: shop.id },
        data: {
          menuSyncStatus: 'failed',
          menuSyncError: (error as Error).message,
        },
      });
      throw error;
    }
  }

  async replaceShopMenu(
    shopDatabaseId: string,
    rawItems: Array<Record<string, unknown>>,
    ensureActive?: ContinuationCheck,
  ) {
    await ensureActive?.();
    const shop = await this.prisma.shop.findUnique({
      where: { id: shopDatabaseId },
      select: { id: true, brandId: true, shopId: true, city: true },
    });
    if (!shop) throw new NotFoundException('Shop not found');
    const items = normalizeMenuItems(rawItems);
    const now = new Date();

    for (let offset = 0; offset < items.length; offset += 100) {
      await ensureActive?.();
      const chunk = items.slice(offset, offset + 100);
      // One atomic statement per chunk. Concurrent shops can share brand items,
      // so acquire those locks in a consistent order even when menu order varies.
      await this.prisma.$executeRaw`
        WITH saved_items AS (
          INSERT INTO brand_item (
            id, brand_id, name, upc, app_item_id, image_url,
            source_shop_id, source_city, last_seen_at, updated_at
          )
          SELECT gen_random_uuid(), ${shop.brandId}::uuid, item.name, item.upc,
                 item."appItemId", item."imageUrl", ${shop.shopId}::text,
                 ${shop.city}::text, ${now}::timestamptz, now()
          FROM jsonb_to_recordset(${JSON.stringify(chunk)}::jsonb)
            AS item(name text, upc text, "appItemId" text, "imageUrl" text)
          ORDER BY item."appItemId" COLLATE "C"
          ON CONFLICT (brand_id, app_item_id) DO UPDATE SET
            name = EXCLUDED.name, upc = EXCLUDED.upc,
            image_url = COALESCE(EXCLUDED.image_url, brand_item.image_url),
            source_shop_id = EXCLUDED.source_shop_id, source_city = EXCLUDED.source_city,
            last_seen_at = EXCLUDED.last_seen_at, updated_at = EXCLUDED.updated_at
          RETURNING brand_id, source_shop_id, name, upc, app_item_id, last_seen_at
        )
        INSERT INTO brand_shop_item (
          id, brand_id, shop_id, name, upc, app_item_id,
          available, source, last_error, last_seen_at, updated_at
        )
        SELECT gen_random_uuid(), brand_id, source_shop_id, name, upc, app_item_id,
               true, 'menu', NULL, last_seen_at, now()
        FROM saved_items
        ORDER BY app_item_id COLLATE "C"
        ON CONFLICT (brand_id, shop_id, app_item_id) DO UPDATE SET
          name = EXCLUDED.name, upc = EXCLUDED.upc, available = true,
          source = 'menu', last_error = NULL,
          last_seen_at = EXCLUDED.last_seen_at, updated_at = EXCLUDED.updated_at
      `;
    }
    await ensureActive?.();
    await this.prisma.brandShopItem.deleteMany({
      where: {
        brandId: shop.brandId,
        shopId: shop.shopId,
        lastSeenAt: { lt: now },
      },
    });
    await this.prisma.shop.update({
      where: { id: shop.id },
      data: {
        menuSyncStatus: 'done',
        menuSyncedAt: now,
        menuSyncError: null,
        menuItemCount: items.length,
      },
    });
    return items.length;
  }

  async syncBrandMenus(
    brandId: string,
    onProgress?: (completed: number, total: number, shopId: string) => Promise<void> | void,
    ensureActive?: ContinuationCheck,
    inventoryIncomplete = false,
  ) {
    await ensureActive?.();
    const brand = await this.prisma.brand.findUnique({
      where: { id: brandId },
      select: {
        id: true,
        brandName: true,
        shops: {
          where: { deletedAt: null },
          select: { id: true, shopId: true, city: true },
          orderBy: [{ city: 'asc' }, { shopId: 'asc' }],
        },
      },
    });
    if (!brand) throw new NotFoundException('Brand not found');

    const sampledShops = selectMenuSampleShops(brand.shops);
    const sampledCities = new Set(brand.shops.map(shop => shop.city?.trim().toLocaleLowerCase() || '__unknown__')).size;
    const syncStartedAt = new Date();
    let cursor = 0;
    let succeeded = 0;
    let totalItems = 0;
    const failures: Array<{ shopId: string; error: string }> = [];
    const concurrency = Math.min(3, Math.max(1, sampledShops.length));

    const worker = async () => {
      while (true) {
        const index = cursor++;
        if (index >= sampledShops.length) return;
        const shop = sampledShops[index];
        await ensureActive?.();
        try {
          const result = await this.syncShopMenu(shop.id, ensureActive);
          succeeded++;
          totalItems += result.itemCount;
        } catch (error) {
          await ensureActive?.();
          failures.push({ shopId: shop.shopId, error: (error as Error).message });
        }
        await onProgress?.(index + 1, sampledShops.length, shop.shopId);
      }
    };
    await Promise.all(Array.from({ length: concurrency }, () => worker()));

    // A successful city sample cannot rule out a SKU exclusive to an unsampled store.
    if (!inventoryIncomplete && sampledShops.length > 0 && sampledShops.length === brand.shops.length && failures.length === 0) {
      await ensureActive?.();
      await this.prisma.brandItem.deleteMany({
        where: { brandId: brand.id, lastSeenAt: { lt: syncStartedAt } },
      });
    }

    return {
      brandId: brand.id,
      brandName: brand.brandName,
      totalShops: sampledShops.length,
      availableShops: brand.shops.length,
      sampledCities,
      shopsSucceeded: succeeded,
      shopsFailed: failures.length,
      totalItems,
      failures: failures.slice(0, 100),
    };
  }

  async listBrandItems(brandId: string, params: { page?: number; limit?: number; q?: string }) {
    const page = Math.max(1, params.page ?? 1);
    const limit = Math.min(200, Math.max(1, params.limit ?? 50));
    const where: Prisma.BrandItemWhereInput = {
      brandId,
      ...(params.q ? {
        OR: [
          { name: { contains: params.q, mode: 'insensitive' } },
          { upc: { contains: params.q } },
          { appItemId: { contains: params.q } },
          { sourceShopId: { contains: params.q } },
          { sourceCity: { contains: params.q, mode: 'insensitive' } },
        ],
      } : {}),
    };
    const [data, total, shopsWithMenu, lastSynced] = await Promise.all([
      this.prisma.brandItem.findMany({
        where,
        orderBy: [{ name: 'asc' }, { appItemId: 'asc' }],
        skip: (page - 1) * limit,
        take: limit,
      }),
      this.prisma.brandItem.count({ where }),
      this.prisma.shop.count({ where: { brandId, deletedAt: null, menuSyncStatus: 'done' } }),
      this.prisma.shop.findFirst({
        where: { brandId, deletedAt: null, menuSyncedAt: { not: null } },
        orderBy: { menuSyncedAt: 'desc' },
        select: { menuSyncedAt: true },
      }),
    ]);
    return { data, total, page, limit, shopsWithMenu, lastSyncedAt: lastSynced?.menuSyncedAt ?? null };
  }

  private decryptSecret(encrypted: string) {
    const encryptionKey = this.config.get<string>('APP_SECRET_ENCRYPTION_KEY') ?? '';
    return encryptionKey ? decrypt(encrypted, encryptionKey) : encrypted;
  }

  private async fetchApplicationShopDetails(
    applicationId: string,
    appId: string,
    appSecret: string,
    ensureActive?: ContinuationCheck,
    session?: StoreFetchSession,
  ): Promise<ApplicationShopDetails> {
    const previous = session?.last;
    if (previous?.applicationId === applicationId && previous.appId === appId) return previous.scan;
    const failed = session?.failedList;
    if (failed?.applicationId === applicationId && failed.appId === appId) throw new Error(failed.message);
    const check = async () => {
      await ensureActive?.();
      await this.assertApplicationHasNoLiveEmergency(applicationId);
    };
    const startedAt = new Date();
    let mappings: Map<string, string>;
    try {
      mappings = await fetchShopIdMap(appId, appSecret, undefined, {
        strictInventory: true, maxRateLimitRetries: 2, beforePage: check,
      });
    } catch (error) {
      // Only share directory failures, never a brand cancellation or emergency.
      if (session && error instanceof Error && error.message.startsWith('POST /v1/shop/shop/list ')) {
        session.failedList = { applicationId, appId, message: error.message };
      }
      throw error;
    }
    const scan = await this.inspectDirectory(appId, appSecret, mappings, startedAt, check);
    await this.freshness?.application(applicationId, appId, startedAt, mappings.size, scan.failures);
    if (session) session.last = { applicationId, appId, scan };
    return scan;
  }

  private async inspectDirectory(appId: string, appSecret: string, mappings: Map<string, string>,
    startedAt: Date, check: ContinuationCheck): Promise<ApplicationShopDetails> {
    const targets = unambiguousShopMappings(mappings);
    const read = await readStoreDetails(appId, appSecret, targets, check);
    const observations = new Map<string, Observation>();
    for (const [shopId, appShopId] of mappings) {
      observations.set(shopId, { shopId, appShopId, brandId: null, reason: 'mapping', at: startedAt });
    }
    for (const row of targets) {
      observations.set(row.shopId, { ...row, brandId: null, reason: read.failuresById.get(row.shopId) ?? 'limited', at: new Date() });
    }
    const details: CatalogShopDetail[] = [];
    for (const { shop, detail, checkedAt } of read.details) {
      const brandId = verifiedShopBrand(shop, detail);
      observations.set(shop.shopId, { ...shop, at: checkedAt, brandId, reason: brandId ? 'confirmed' : 'invalid' });
      if (!brandId) continue;
      details.push({
        ...shop, brandId,
        name: textValue(detail.name) || null,
        city: inferShopCity(detail),
        address: textValue(detail.addr ?? detail.poi_name) || null,
        latitude: inventoryCoordinate(detail.lat, 90),
        longitude: inventoryCoordinate(detail.lng, 180),
      });
    }
    const failures = mappings.size - details.length;
    const scan: ApplicationShopDetails = {
      details, totalMappings: mappings.size, failures, observations, startedAt,
      unverified: failures - read.failures, recovered: read.recovered, rateLimited: read.rateLimited,
      authorizationFailures: read.authorizationFailures,
    };
    return scan;
  }

  private recovering = false;

  @Cron('30 7,22,37,52 * * * *')
  async recoverPending() {
    const health = this.freshness;
    if (!health || this.recovering || process.env.NODE_ENV !== 'production'
        || process.env.SCHEDULED_JOBS_ENABLED === 'false' || deprioritizeJobs() || pools.jobs.pressured) return;
    this.recovering = true;
    try {
      const pending = await health.pending();
      for (const brandId of new Set(pending.map(row => row.brandId))) {
        if (deprioritizeJobs() || pools.jobs.pressured) break;
        const rows = pending.filter(row => row.brandId === brandId);
        const brand = await this.prisma.brand.findUnique({
          where: { id: brandId }, select: {id:true,brandId:true,country:true,deletedAt:true,
            application: { select: {id:true, country:true, appId:true, appSecret:true, deletedAt:true} }},
        });
        const app = brand?.application;
        if (!brand || !app || app.id !== rows[0].app || app.deletedAt || brand.deletedAt || app.country !== brand.country) continue;
        const check = async () => {
          if (deprioritizeJobs() || pools.jobs.pressured) throw new Error('Orders take priority');
          await this.assertApplicationHasNoLiveEmergency(app.id);
        };
        try {
          const scan = await this.inspectDirectory(app.appId, this.decryptSecret(app.appSecret),
            new Map(rows.map(row => [row.shopId, row.appShopId])), new Date(), check);
          await check();
          await this.prisma.$transaction(async tx => {
            await lockShopDownloadScope(tx, brand, app);
            await this.assertApplicationHasNoLiveEmergency(app.id, tx);
            const active = await health.stillPending(tx, rows, brand.brandId, app.appId);
            if (!active.length) return;
            const current = new Map(active.map(row => [row.shopId, row.appShopId]));
            const verified = scan.details.filter(s => s.brandId === brand.brandId && current.get(s.shopId) === s.appShopId);
            await this.saveLinkedStores(tx, brandId, verified, true);
            await health.record(tx, { ...brand, application: app }, active, scan.observations, scan.startedAt, true);
          });
        } catch {
          Logger.warn('Deferred a pending store check. No application-wide rerun.', 'CatalogSync');
        }
      }
    } finally { this.recovering = false; }
  }

  private async assertApplicationHasNoLiveEmergency(applicationId: string, db: Pick<Prisma.TransactionClient, 'storeEmergency'> = this.prisma): Promise<void> {
    const emergency = await db.storeEmergency.findFirst({
      where: {
        ...storeEmergencyLiveWhere(),
        brand: { applicationId },
      },
      select: { id: true },
      orderBy: { createdAt: 'asc' },
    });
    if (emergency) {
      throw new Error(
        `Store-detail catalog sync deferred while application is protected by active emergency ${emergency.id}`,
      );
    }
  }
}
