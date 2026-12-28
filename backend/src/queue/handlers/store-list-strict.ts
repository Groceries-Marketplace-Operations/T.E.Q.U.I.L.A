const ENDPOINT = 'POST /v1/shop/shop/list';

type RecordValue = Record<string, unknown>;

function record(value: unknown): RecordValue | null {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as RecordValue : null;
}

function count(value: unknown): number | null {
  const n = typeof value === 'string' && /^\d+$/.test(value.trim()) ? Number(value) : value;
  return typeof n === 'number' && Number.isSafeInteger(n) && n >= 0 ? n : null;
}

function identifier(value: unknown): string {
  if (typeof value === 'string') return value.trim();
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? String(value) : '';
}

/** Limit both the HTTP handshake and body consumption without disclosing the body or transport errors. */
export async function readInventoryResponse(
  request: (signal: AbortSignal) => Promise<Response>,
  page: number,
  caller?: AbortSignal,
) {
  const timeout = AbortSignal.timeout(20_000);
  const signal = caller ? AbortSignal.any([caller, timeout]) : timeout;
  const prefix = ENDPOINT + ' page ' + page;
  let res: Response;
  let raw: string;
  try {
    res = await request(signal);
    raw = await res.text();
    signal.throwIfAborted();
  } catch {
    caller?.throwIfAborted();
    throw new Error(prefix + (timeout.aborted ? ' timed out' : ' request failed'));
  }
  // A proxy can return HTTP 429 with an empty or non-JSON response.
  if (res.status === 429) return { res, body: { errno: 10005 } };
  let body: RecordValue | null;
  try {
    // DiDi may send 64-bit identifiers as bare integers, including spaces before the colon.
    body = record(JSON.parse(raw.replace(/"(shop_id|app_shop_id)"\s*:\s*([1-9]\d{9,})(?=\s*[,}])/g, '"$1":"$2"')));
  } catch {
    throw new Error(prefix + ' returned invalid JSON (HTTP ' + res.status + ')');
  }
  const errno = count(body?.errno);
  if (errno === 10005) return { res, body: { errno } };
  if (!res.ok || errno !== 0) {
    throw new Error(prefix + ' failed (HTTP ' + res.status + ', errno=' + (errno ?? 'invalid') + ')');
  }
  return { res, body: { errno, data: body?.data } };
}

/** Reject incomplete pages before any caller can publish the directory. */
export function appendInventoryPage(
  inventory: Map<string, string>,
  value: unknown,
  page: number,
  pageSize: number,
  expectedTotal?: number,
): number {
  const data = record(value);
  const prefix = ENDPOINT + ' page ' + page + ': ';
  if (!data) throw new Error(prefix + 'missing data');
  const total = count(data.total_cnt ?? data.total);
  if (total === null || ('total' in data && count(data.total) !== total)
    || ('total_cnt' in data && count(data.total_cnt) !== total)) {
    throw new Error(prefix + 'invalid or conflicting total');
  }
  if (expectedTotal !== undefined && total !== expectedTotal) throw new Error(prefix + 'total changed during pagination');
  if ('page_no' in data && count(data.page_no) !== page) throw new Error(prefix + 'unexpected page number');
  if ('total_page' in data && count(data.total_page) !== Math.ceil(total / pageSize)
    && !(total === 0 && count(data.total_page) === 1)) {
    throw new Error(prefix + 'inconsistent page count');
  }

  const readRows = (rows: unknown) => {
    if (!Array.isArray(rows)) throw new Error(prefix + 'invalid or missing shop list');
    if (rows.length !== Math.min(pageSize, total - inventory.size)) throw new Error(prefix + 'incomplete or oversized shop list');
    const pairs = new Map<string, string>();
    for (const row of rows) {
      const shop = record(row);
      const id = identifier(shop?.shop_id);
      const code = identifier(shop?.app_shop_id);
      if (!/^[1-9]\d*$/.test(id) || !code || /^(null|undefined)$/i.test(code)) {
        throw new Error(prefix + 'invalid shop_id or app_shop_id');
      }
      if (inventory.has(id) || pairs.has(id)) throw new Error(prefix + 'duplicate or conflicting shop_id');
      // Repeated app_shop_id across different stores is handled per store by unambiguousShopMappings.
      pairs.set(id, code);
    }
    return pairs;
  };
  const pairs = readRows('shop_list' in data ? data.shop_list : data.shops);
  if ('shop_list' in data && 'shops' in data) {
    const alternate = readRows(data.shops);
    for (const [id, code] of pairs) {
      if (alternate.get(id) !== code) throw new Error(prefix + 'conflicting shop lists');
    }
  }
  for (const [id, code] of pairs) inventory.set(id, code);
  return total;
}
