import type { ShopSyncMapping } from './shop-sync.util';

interface Incoming extends ShopSyncMapping {
  name: string | null;
  city: string | null;
  address: string | null;
  latitude: string | null;
  longitude: string | null;
}

interface Local extends Omit<Incoming, 'latitude' | 'longitude'> {
  latitude: { toString(): string } | null;
  longitude: { toString(): string } | null;
  deletedAt: Date | null;
}

export function inventoryCoordinate(value: unknown, bound: number): string | null {
  if (typeof value !== 'string' && typeof value !== 'number') return null;
  const raw = String(value).trim();
  if (!/^[+-]?(?:\d+\.?\d*|\.\d+)$/.test(raw) || Math.abs(Number(raw)) > bound) return null;
  return Number(raw).toFixed(6);
}

function unchanged(row: Local, next: Incoming) {
  return !row.deletedAt && row.appShopId === next.appShopId
    && (!next.name || row.name === next.name)
    && (!next.city || row.city === next.city)
    && (!next.address || row.address === next.address)
    && (!next.latitude || inventoryCoordinate(row.latitude?.toString(), 90) === next.latitude)
    && (!next.longitude || inventoryCoordinate(row.longitude?.toString(), 180) === next.longitude);
}

// Each input has a unique shop ID and a unique store code. A swap (or a
// longer chain) must be committed together, even across a 100-row boundary.
export function planStoreUpdates<T extends Incoming>(incoming: T[], local: Local[]) {
  const previous = new Map(local.map(row => [row.shopId, row]));
  const confirmed = new Map(incoming.map(row => [row.shopId, row]));
  const oldOwner = new Map(local.map(row => [row.appShopId, row.shopId]));
  const newOwner = new Map(incoming.map(row => [row.appShopId, row.shopId]));
  const seen = new Set<string>();
  const batches: T[][] = [];
  let skipped = 0;
  for (const next of incoming) {
    if (seen.has(next.shopId)) continue;
    const prior = previous.get(next.shopId);
    if (prior && unchanged(prior, next)) {
      skipped++;
      continue;
    }
    const group: T[] = [];
    const stack = [next.shopId];
    while (stack.length) {
      const id = stack.pop()!;
      const shop = confirmed.get(id);
      if (!shop || seen.has(id)) continue;
      seen.add(id);
      group.push(shop);
      const oldCode = previous.get(id)?.appShopId;
      const previousOwner = oldOwner.get(shop.appShopId);
      const nextOwner = oldCode && newOwner.get(oldCode);
      if (previousOwner) stack.push(previousOwner);
      if (nextOwner) stack.push(nextOwner);
    }
    const batch = batches[batches.length - 1];
    if (batch && batch.length + group.length <= 100) batch.push(...group);
    else batches.push(group);
  }
  return { batches, unchanged: skipped };
}
