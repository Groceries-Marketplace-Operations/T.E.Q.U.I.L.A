import {
  BATCH_SIZE, COOLDOWN_BATCH_MS, COOLDOWN_RETRY_MS, DIDI_BASE,
  fetchWithEndpointContext, getAuthToken, parseJsonKeepingIds, sleep,
} from '../queue/handlers/didi-food.util';
import type { ShopSyncMapping } from './shop-sync.util';
import { verifiedShopBrand } from './didi-shop-brand';
import { recordDetailLimit, recordDetailSuccess, storeRead } from './didi-read-budget';

const WORKERS = 6;
const LIMIT_COOLDOWN = 61_000;
type Failure = 'limited' | 'authorization' | 'transient' | 'invalid';
type Read = { detail: Record<string, unknown> } | { failure: Failure };

async function readOne(appId: string, secret: string, code: string): Promise<Read> {
  try {
    const token = await getAuthToken(appId, secret, code, AbortSignal.timeout(30_000), { inventory: true });
    if (!token) return { failure: 'invalid' };
    const response = await storeRead(appId, 'detail', () => fetchWithEndpointContext(
      'GET /v1/shop/shop/detail',
      DIDI_BASE + '/v1/shop/shop/detail?auth_token=' + encodeURIComponent(token),
      { signal: AbortSignal.timeout(20_000), redirect: 'error' },
    ));
    const raw = await response.text();
    const body = response.status === 429 ? null : parseJsonKeepingIds(raw);
    const errno = String(body?.errno);
    if (response.status === 429 || errno === '10005') {
      recordDetailLimit(appId, response.headers.get('retry-after'));
      return { failure: 'limited' };
    }
    if (errno === '10101') return { failure: 'authorization' };
    if (response.status >= 500 || response.status === 408) return { failure: 'transient' };
    if (!response.ok || errno !== '0' || !body.data || typeof body.data !== 'object' || Array.isArray(body.data)) {
      return { failure: 'invalid' };
    }
    recordDetailSuccess(appId);
    return { detail: body.data };
  } catch (error) {
    // Authentication failures include the numeric errno. Never store tokens, URLs or raw server messages.
    const message = (error as Error)?.message ?? '';
    if (message.includes('errno=10005)')) return { failure: 'limited' };
    if (message.includes('errno=10101)')) return { failure: 'authorization' };
    if (/errno=\d+\)/.test(message)) return { failure: 'invalid' };
    return { failure: 'transient' };
  }
}

// Only idempotent inventory reads. One deferred retry per transient failure,
// with a shared cooldown measured from the last throttled response.
export async function readStoreDetails(
  appId: string,
  secret: string,
  shops: readonly ShopSyncMapping[],
  check?: () => Promise<void> | void,
  pause: (ms: number) => Promise<void> = sleep,
) {
  const details: Array<{ shop: ShopSyncMapping; detail: Record<string, unknown>; checkedAt: Date }> = [];
  const failuresById = new Map<string, Failure>();
  const retries: ShopSyncMapping[] = [];
  let retryAt = 0;
  let rateLimited = 0;
  let recovered = 0;
  let authorizationFailures = 0;
  let transientFailures = 0;
  let invalidResponses = 0;
  let width = WORKERS;
  let limitedGroups = 0;
  let cleanGroups = 0;
  let exhausted = false;
  async function pass(targets: readonly ShopSyncMapping[], retry: boolean) {
    for (let offset = 0; offset < targets.length;) {
      await check?.();
      const batch = targets.slice(offset, offset + width);
      const results = await Promise.all(batch.map(shop => readOne(appId, secret, shop.appShopId)));
      offset += batch.length;
      let throttled = 0;
      for (const [i, result] of results.entries()) {
        const shop = batch[i];
        if ('detail' in result) {
          details.push({ shop, detail: result.detail, checkedAt: new Date() });
          failuresById.delete(shop.shopId);
          if (retry && verifiedShopBrand(shop, result.detail)) recovered++;
          continue;
        }
        failuresById.set(shop.shopId, result.failure);
        if (result.failure === 'limited') {
          throttled++;
          if (!retry) rateLimited++;
        }
        if (!retry && (result.failure === 'limited' || result.failure === 'transient')) {
          retries.push(shop);
          const delay = result.failure === 'limited' ? LIMIT_COOLDOWN : COOLDOWN_RETRY_MS;
          retryAt = Math.max(retryAt, Date.now() + delay);
        } else if (result.failure === 'authorization') authorizationFailures++;
        else if (result.failure === 'invalid') invalidResponses++;
        else transientFailures++;
      }
      if (throttled) {
        cleanGroups = 0;
        width = Math.max(2, Math.floor(width / 2));
      } else if (++cleanGroups >= 5) {
        width = Math.min(WORKERS, width + 1);
        cleanGroups = 0;
      }
      limitedGroups = throttled === batch.length ? limitedGroups + 1 : 0;
      if (limitedGroups >= 2 || (retry && limitedGroups)) {
        // Preserve verified stores. Unattempted stores must count as unconfirmed.
        exhausted = true;
        break;
      }
      if (offset < targets.length) {
        await pause(limitedGroups ? LIMIT_COOLDOWN : Math.ceil(COOLDOWN_BATCH_MS * WORKERS / BATCH_SIZE));
      }
    }
    await check?.();
  }
  await pass(shops, false);
  if (retries.length && !exhausted) {
    const delay = retryAt - Date.now();
    if (delay > 0) await pause(delay);
    await pass(retries, true);
  }
  return {
    details, failuresById, failures: shops.length - details.length, rateLimited, recovered,
    authorizationFailures, transientFailures, invalidResponses,
  };
}
