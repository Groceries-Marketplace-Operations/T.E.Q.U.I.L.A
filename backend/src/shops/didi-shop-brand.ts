import { ConflictException } from '@nestjs/common';
import type { Prisma } from '@prisma/client';
import type { ShopSyncMapping } from './shop-sync.util';

function identifier(value: unknown): string {
  if (typeof value === 'string') return value.trim();
  return typeof value === 'number' && Number.isSafeInteger(value) ? String(value) : '';
}

// The directory is application-wide. Only the detail can establish ownership.
export function verifiedShopBrand(shop: ShopSyncMapping, detail: Record<string, unknown>): string | null {
  for (const value of [detail.shop_id, detail.shopId]) {
    if (value != null && identifier(value) !== shop.shopId) return null;
  }
  for (const value of [detail.app_shop_id, detail.appShopId]) {
    if (value != null && identifier(value) !== shop.appShopId) return null;
  }
  const brandId = identifier(detail.brand_id ?? detail.brandId);
  if (detail.brandId != null && identifier(detail.brandId) !== brandId) return null;
  return /^[1-9]\d*$/.test(brandId) ? brandId : null;
}

export function unambiguousShopMappings(mappings: Map<string, string>): ShopSyncMapping[] {
  const seen = new Set<string>();
  const duplicates = new Set<string>();
  for (const code of mappings.values()) {
    if (seen.has(code.trim())) duplicates.add(code.trim());
    seen.add(code.trim());
  }
  const shops: ShopSyncMapping[] = [];
  for (const [shopId, code] of mappings) {
    const appShopId = code.trim();
    if (!/^[1-9]\d*$/.test(shopId) || !appShopId || /^(undefined|null)$/i.test(appShopId)
      || duplicates.has(appShopId)) continue;
    shops.push({ shopId, appShopId });
  }
  return shops;
}

// The brand or its application may have changed during a long download.
export async function lockShopDownloadScope(
  tx: Prisma.TransactionClient,
  brand: { id: string; brandId: string },
  application: { id: string; appId: string },
) {
  const locked = await tx.$queryRaw<{ id: string }[]>`
    SELECT b.id FROM brand b JOIN application a ON a.id = b.application_id
    WHERE b.id = ${brand.id}::uuid AND a.id = ${application.id}::uuid
      AND b.brand_id = ${brand.brandId} AND a.app_id = ${application.appId}
      AND b.deleted_at IS NULL AND a.deleted_at IS NULL AND a.country = b.country
    FOR NO KEY UPDATE OF b FOR SHARE OF a
  `;
  if (locked.length !== 1) throw new ConflictException('The application link changed during the fetch');
}
