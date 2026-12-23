import type { Queue } from 'bullmq';

export const OXXO_MX_BRAND_ID = '5764608733780050776';
export const OXXO_MX_POOL = 'ka-MX-oxxo';
export const OXXO_QUEUE = 'auto-open-oxxo';

export function inManagedScope(key: string, externalBrandId: string) {
  if (key === OXXO_MX_POOL) return externalBrandId === OXXO_MX_BRAND_ID;
  if (key === 'ka-MX') return externalBrandId !== OXXO_MX_BRAND_ID;
  return true;
}

export function autoOpenQueue(key: string | null | undefined, standard: Queue, oxxo?: Queue) {
  if (key !== OXXO_MX_POOL) return standard;
  if (!oxxo) throw new Error('Missing dedicated OXXO queue');
  return oxxo;
}
