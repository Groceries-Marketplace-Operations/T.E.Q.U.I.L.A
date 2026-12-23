import type { AutoOpenPool, Brand, Country } from '../../types';

// The external ID is a string. Internal UUIDs and display names are not stable identifiers across environments.
const OXXO_MX_BRAND_ID = '5764608733780050776';

export function mexicoScope(key?: string, split = false) {
  if (key === 'ka-MX-oxxo') return 'oxxo';
  if (key === 'ka-MX' && split) return 'rest';
  return null;
}

export function brandsForPool(brands: Brand[], pool: AutoOpenPool | null, split: boolean) {
  if (!pool?.managedKey) return brands;
  const scope = mexicoScope(pool.managedKey, split);
  return brands.filter(brand => brand.kaType === 'KA' && brand.country === pool.country
    && (!scope || (brand.brandId === OXXO_MX_BRAND_ID) === (scope === 'oxxo')));
}

export function visiblePools(pools: AutoOpenPool[], country: Country | '') {
  const filtered = pools.filter(pool => !country || pool.country === country);
  // Keep unrelated pools in their original order, with the two managed MX groups together.
  const main = filtered.findIndex(pool => pool.managedKey === 'ka-MX');
  const oxxo = filtered.findIndex(pool => pool.managedKey === 'ka-MX-oxxo');
  if (main < 0 || oxxo < 0) return filtered;
  const pair = [filtered[main], filtered[oxxo]];
  filtered.splice(Math.max(main, oxxo), 1);
  filtered.splice(Math.min(main, oxxo), 1, ...pair);
  return filtered;
}

export function beforeMexicoSplit(pool: AutoOpenPool | undefined, runAt: string, splitAt?: string) {
  return pool?.managedKey === 'ka-MX' && Boolean(splitAt && Date.parse(runAt) < Date.parse(splitAt));
}
