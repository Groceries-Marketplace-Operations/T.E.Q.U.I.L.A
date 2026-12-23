import { Prisma } from '@prisma/client';
import { OrderStatus } from '../didi-order-webhooks/order-status';
import { DIDI_BASE, parseJsonKeepingIds } from '../queue/handlers/didi-food.util';
import { listStallSettings, resolveStallSettings } from './cr-stall-settings';
import { operationalDay } from './store-cr.util';

// Only stages before pickup. A rider travelling to a customer is not a reason to close a shop.
const beforePickup = [OrderStatus.CREATED, OrderStatus.ASSIGNED, OrderStatus.ARRIVED_AT_B,
  OrderStatus.REASSIGNED, OrderStatus.STORE_ACCEPTED];

export type StallEvidence = {
  stalled: string[];
  stallMinutes: number;
  stallMinimum: number;
  stallShopId: string;
};
export type StallCandidate = StallEvidence & {
  brandId: string;
  applicationId: string;
  shopId: string;
  appShopId: string;
  operationalStart: Date;
};

export function stallEvidence(value: Prisma.JsonValue | null): StallEvidence | null {
  if (!value || Array.isArray(value) || typeof value !== 'object' || !('stalled' in value)) return null;
  const { stalled, stallMinutes, stallMinimum, stallShopId } = value;
  if (!Array.isArray(stalled) || !stalled.every((id): id is string => typeof id === 'string' && /^\d{1,20}$/.test(id))
    || typeof stallShopId !== 'string' || typeof stallMinutes !== 'number' || typeof stallMinimum !== 'number'
    || !Number.isInteger(stallMinutes) || stallMinutes < 5 || stallMinutes > 180
    || !Number.isInteger(stallMinimum) || stallMinimum < 1 || stallMinimum > 100
    || new Set(stalled).size < stallMinimum) return null;
  return { stalled: [...new Set(stalled)], stallMinutes, stallMinimum, stallShopId };
}

// Use the (application_id, terminal_time) index and demand an exact store match.
// There is one lifecycle per (application, order), regardless of webhook retries.
// The acceptance mode, including Shopper 12011, never filters the lifecycle.
export async function stallCandidates(db: Prisma.TransactionClient, now: Date): Promise<StallCandidate[]> {
  const brands = await db.brand.findMany({
    where: { deletedAt: null, crAutoClosureEnabled: true, application: { deletedAt: null,
      orderWebhookCreatedAt: { not: null }, orderWebhookTokenHash: { not: null }, orderWebhookDisabledAt: null } },
    select: { id: true, applicationId: true, country: true, crAutoClosureEnabled: true },
  });
  if (!brands.length) return [];
  const overrides = await listStallSettings(db);
  const scopes = brands.flatMap(b => {
    const { crStallClosureEnabled, crStallMinOrders, crStallMinutes } = resolveStallSettings(b, overrides);
    if (!crStallClosureEnabled || !b.applicationId) return [];
    const start = operationalDay(b.country, now).start;
    const cutoff = new Date(+now - crStallMinutes * 60_000);
    if (cutoff <= start) return [];
    return [Prisma.sql`(${b.id}::uuid,${b.applicationId}::uuid,${start}::timestamptz,${cutoff}::timestamptz,
      ${crStallMinOrders}::int,${crStallMinutes}::int)`];
  });
  if (!scopes.length) return [];
  return db.$queryRaw<StallCandidate[]>`
    WITH cfg(brand,app,opening,cutoff,minimum,minutes) AS (VALUES ${Prisma.join(scopes)}),
    eligible AS MATERIALIZED (
      SELECT cfg.*,o.didi_shop_id,o.app_shop_id,o.order_id,o.event_time
      FROM cfg JOIN completion_rate_order o ON o.application_id=cfg.app
      WHERE o.terminal_time IS NULL AND o.status IN (${Prisma.join(beforePickup)})
        AND o.created_time >= cfg.opening AND o.created_time < cfg.cutoff
        AND o.event_time >= cfg.opening AND o.event_time < cfg.cutoff
    )
    SELECT e.brand AS "brandId", e.app AS "applicationId", s.id AS "shopId",
      s.app_shop_id AS "appShopId", s.shop_id AS "stallShopId", e.opening AS "operationalStart",
      e.minimum AS "stallMinimum", e.minutes AS "stallMinutes",
      array_agg(e.order_id ORDER BY e.event_time, e.order_id) AS stalled
    FROM eligible e JOIN shop s ON s.brand_id=e.brand AND s.shop_id=e.didi_shop_id
      AND s.app_shop_id=e.app_shop_id AND s.deleted_at IS NULL
    WHERE NOT EXISTS (SELECT 1 FROM store_cr_closure c WHERE c.shop_id=s.id
      AND c.operational_start=e.opening AND c.status <> 'suppressed')
    GROUP BY e.brand,e.app,s.id,e.opening,e.minimum,e.minutes
    HAVING count(*) >= e.minimum
    ORDER BY min(e.event_time),s.id`;
}

// Delivery webhooks report courier status (120/130). Order detail can simultaneously
// report STORE_ACCEPTED (200). Both clocks must be older than the configured delay.
export function detailStillStalled(data: any, orderId: string, shopId: string, appShopId: string, cutoff: Date, start: Date) {
  if (!data || String(data.order_id) !== orderId || String(data.shop?.shop_id) !== shopId
    || String(data.shop?.app_shop_id) !== appShopId || !beforePickup.includes(Number(data.status))
    || ![false, 0, '0'].includes(data.order_timing)
    || ![data.create_time, data.shop_confirm_time, data.cancel_time, data.complete_time].every(
      v => (typeof v === 'string' || typeof v === 'number') && /^\d{1,10}$/.test(String(v)))
    || Number(data.cancel_time) !== 0 || Number(data.complete_time) !== 0) return false;
  const created = Number(data.create_time);
  const confirmed = Number(data.shop_confirm_time);
  if (!Number.isSafeInteger(created) || created * 1000 < +start || !Number.isSafeInteger(confirmed)
    || confirmed < 0 || (Number(data.status) === OrderStatus.STORE_ACCEPTED && !confirmed)) return false;
  return Math.max(created, confirmed) * 1000 < +cutoff;
}

export async function verifyStall(token: string, source: StallEvidence, appShopId: string, start: Date) {
  const { stallShopId, stallMinimum, stallMinutes } = source;
  const ids = Array.from(new Set(source.stalled));
  const checkedAt = Date.now();
  const cutoff = new Date(checkedAt - stallMinutes * 60_000);
  const signal = AbortSignal.timeout(25_000);
  const verified: string[] = [];
  const remoteStatus = new Map<string, number>();
  let unavailable = false;
  for (let i = 0; i < ids.length && verified.length < stallMinimum; i += 3) {
    const batch = await Promise.all(ids.slice(i, i + 3).map(async id => {
      const url = new URL(DIDI_BASE + '/v1/order/order/detail');
      url.searchParams.set('auth_token', token);
      url.searchParams.set('order_id', id);
      try {
        const response = await fetch(url, { signal, redirect: 'error' });
        const body = parseJsonKeepingIds(await response.text());
        if (!response.ok || body?.errno !== 0 || !body.data) throw new Error('Unavailable');
        if (!detailStillStalled(body.data, id, stallShopId, appShopId, cutoff, start)) return null;
        remoteStatus.set(id, Number(body.data.status));
        return id;
      } catch { unavailable = true; return null; }
    }));
    for (const id of batch) if (id) verified.push(id);
    if (signal.aborted || verified.length + ids.length - i - batch.length < stallMinimum) break;
  }
  if (verified.length < stallMinimum) {
    if (unavailable) throw new Error('Cannot verify enough inactive orders with DiDi');
    return null;
  }
  return { checkedAt, remoteStatus, evidence: { stalled: verified, stallMinimum, stallMinutes, stallShopId } };
}

export type StallProof = NonNullable<Awaited<ReturnType<typeof verifyStall>>>;

// Check local progress again under the existing brand lock. An intervening
// pickup, cancellation, fresh update, configuration change or reassignment wins.
export async function recheckStall(db: Prisma.TransactionClient, proof: StallProof,
  scope: { applicationId: string; appShopId: string; operationalStart: Date }) {
  if (Date.now() - proof.checkedAt > 40_000) return null;
  const { evidence } = proof;
  const window = { gte: scope.operationalStart, lt: new Date(proof.checkedAt - evidence.stallMinutes * 60_000) };
  const rows = await db.completionRateOrder.findMany({
    where: { applicationId: scope.applicationId, appShopId: scope.appShopId, didiShopId: evidence.stallShopId,
      terminalTime: null, orderId: { in: evidence.stalled }, status: { in: beforePickup },
      createdTime: window, eventTime: window }, select: { orderId: true, status: true },
  });
  const stalled = rows.filter(row => {
    const status = proof.remoteStatus.get(row.orderId);
    // A different courier stage could be a missing recent webhook. Store acceptance
    // is a separate clock, already checked against shop_confirm_time in the detail.
    return status === row.status || status === OrderStatus.STORE_ACCEPTED;
  }).map(row => row.orderId);
  if (stalled.length < evidence.stallMinimum) return null;
  return { ...evidence, stalled };
}
