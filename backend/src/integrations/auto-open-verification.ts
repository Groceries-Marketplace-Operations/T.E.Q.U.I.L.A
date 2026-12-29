import { decrypt } from '../common/crypto.util';
import { DetailCooldownError, recordDetailLimit, recordDetailSuccess, storeRead } from '../shops/didi-read-budget';
import { DIDI_BASE, fetchWithEndpointContext, parseJsonKeepingIds } from '../queue/handlers/didi-food.util';

export type OpeningShop = { shopId: string; appShopId: string; name?: string | null };
export type OpeningOutcome = 'pending' | 'opened' | 'closed' | 'failed' | 'unverified' | 'emergency' | 'cr' | 'configuration' | 'simulation';
export type OpeningReason = 'pending' | 'verify_auth' | 'biz_open' | 'biz_closed' | 'auth' | 'request' | 'no_ack' | 'identity'
  | 'detail' | 'unknown_status' | 'emergency' | 'cr' | 'configuration' | 'simulation' | 'guard' | 'auth_cooldown';
export interface OpeningEvidence {
  outcome: OpeningOutcome;
  reason: OpeningReason;
  code?: string;
}

// Decrypt once per brand. A missing key or an invalid ciphertext must never be sent to DiDi.
export function openingSecret(ciphertext: string, key: string | undefined) {
  if (!key) return null;
  try {
    return decrypt(ciphertext, key) || null;
  } catch {
    return null;
  }
}

// Only persist safe codes. Transport errors and provider messages can include token URLs.
function providerCode(errno: unknown, http: number) {
  if (http === 429 || http >= 500) return 'HTTP ' + http;
  return /^-?\d{1,12}$/.test(String(errno)) && Number(errno) !== 0
    ? String(errno) : 'HTTP ' + http;
}

export class OpeningRejected extends Error {}

export function openingFailure(error: unknown, stage: 'auth' | 'guard' | 'write'): OpeningEvidence {
  const code = error instanceof OpeningRejected ? error.message
    : error instanceof Error && /\bHTTP (?:401|403|408|429|5\d\d)\b/i.test(error.message)
      ? error.message.match(/\bHTTP (?:401|403|408|429|5\d\d)\b/i)![0].toUpperCase()
    : error instanceof Error ? /errno=(-?\d{1,12})\b/.exec(error.message)?.[1] : undefined;
  if (stage === 'auth') return { outcome: 'failed', reason: 'auth', code };
  if (stage === 'guard') {
    const localCode = (error as { code?: unknown } | null)?.code;
    return { outcome: 'failed', reason: 'guard',
      code: typeof localCode === 'string' && /^P\d{4}$/.test(localCode) ? localCode : undefined };
  }
  if (stage === 'write' && !(error instanceof OpeningRejected)) {
    return { outcome: 'unverified', reason: 'no_ack', code };
  }
  return { outcome: 'failed', reason: 'request', code };
}

export async function requestOpening(authToken: string): Promise<void> {
  const endpoint = 'POST /v1/shop/shop/setStatus';
  const response = await fetchWithEndpointContext(endpoint, DIDI_BASE + '/v1/shop/shop/setStatus', {
    method: 'POST', redirect: 'error',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ auth_token: authToken, biz_status: 1, auto_switch: 3 }),
    signal: AbortSignal.timeout(8000),
  });
  const text = await response.text();
  // A timeout or gateway error is not proof of rejection. Use readback,
  // never send a second setStatus to discover the result of the first one.
  if (response.status === 408 || response.status >= 500) throw new Error('HTTP ' + response.status);
  if (response.status === 429) throw new OpeningRejected('HTTP 429');
  const body = parseJsonKeepingIds(text);
  if (!response.ok || (body?.errno != null && body.errno !== 0)) {
    throw new OpeningRejected(providerCode(body?.errno, response.status));
  }
  if (body?.errno !== 0) throw new Error('Missing acknowledgement');
}

// Read after the write and outside the opening permit. Never repeat a write to verify it.
export async function verifyOpening(shop: OpeningShop, token: string, appId?: string): Promise<OpeningEvidence> {
  try {
    const request = () => fetchWithEndpointContext('GET /v1/shop/shop/detail',
      DIDI_BASE + '/v1/shop/shop/detail?auth_token=' + encodeURIComponent(token),
      { method: 'GET', redirect: 'error', signal: AbortSignal.timeout(8000) });
    const response = appId ? await storeRead(appId, 'detail', request) : await request();
    const text = await response.text();
    const body = response.status === 429 ? null : parseJsonKeepingIds(text);
    if (appId && (response.status === 429 || String(body?.errno) === '10005')) {
      recordDetailLimit(appId, response.headers.get('retry-after'));
    }
    if (!response.ok || body?.errno !== 0) {
      return { outcome: 'unverified', reason: 'detail', code: providerCode(body?.errno, response.status) };
    }
    const d = body.data;
    if (String(d?.shop_id ?? d?.shopId) !== shop.shopId ||
        String(d?.app_shop_id ?? d?.appShopId) !== shop.appShopId) {
      return { outcome: 'unverified', reason: 'identity' };
    }
    if (appId) recordDetailSuccess(appId);
    const status = d.biz_status ?? d.bizStatus;
    if (status === 1 || status === '1') return { outcome: 'opened', reason: 'biz_open' };
    if (status === 2 || status === '2') return { outcome: 'closed', reason: 'biz_closed' };
    return { outcome: 'unverified', reason: 'unknown_status' };
  } catch (error) {
    if (error instanceof DetailCooldownError) return { outcome: 'unverified', reason: 'detail', code: '10005' };
    return { outcome: 'unverified', reason: 'detail' };
  }
}
