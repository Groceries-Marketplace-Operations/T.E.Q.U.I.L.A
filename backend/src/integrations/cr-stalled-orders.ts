import { ConfigService } from '@nestjs/config';
import { Queue } from 'bullmq';
import { PrismaService } from '../prisma/prisma.service';

interface StalledShop {
  id: string;
  brandName: string;
  name: string;
  appShopId: string;
  shopper: number;
  external: number;
  automatic: number;
  oldest: Date;
}

export function preventiveSettings(config: ConfigService) {
  function integer(key: string, fallback: number, min: number, max: number) {
    const value = Number(config.get(key));
    return Number.isSafeInteger(value) && value >= min && value <= max ? value : fallback;
  }
  return {
    enabled: String(config.get('CR_STALL_ALERTS_ENABLED', 'true')).toLowerCase() === 'true',
    minutes: integer('CR_STALL_MINUTES', 15, 5, 45),
    minimum: integer('CR_STALL_MIN_ORDERS', 3, 2, 100),
  };
}

const clean = (s: string) => s.replace(/[\r\n\t]+/g, ' ').slice(0, 65);

export function stalledText(rows: StalledShop[], now: Date, minutes: number) {
  const lines = rows.map(row => {
    const modes = [
      row.shopper && `${row.shopper} Shopper`,
      row.external && `${row.external} con aceptación externa`,
      row.automatic && `${row.automatic} con fallo de aceptación automática`,
    ].filter(Boolean).join(' · ');
    const age = Math.floor((+now - +row.oldest) / 60_000);
    return `${clean(row.brandName)} · ${clean(row.name)} (${clean(row.appShopId)})\n${modes} · hasta ${age} min sin avance`;
  });
  return [
    '⚠️ Pedidos sin avance registrado en Tequila',
    `Sin actualización por al menos ${minutes} min. Revisar en DiDi antes de intervenir.`,
    ...lines,
    'Aviso preventivo. No hay cierre por este aviso. El cierre por inactividad se verifica por separado según la regla de la marca e incluye Shopper.',
  ].join('\n\n');
}

// Only orderNew deliveries with explicit evidence and a corresponding open
// lifecycle can trigger a warning. Never treat a missing confirmation as a
// cancellation or infer the merchant's workflow from the brand alone.
export async function alertStalledOrders(prisma: PrismaService, config: ConfigService, queue: Queue, url: string) {
  const { enabled, minutes, minimum } = preventiveSettings(config);
  if (!enabled) return;
  const now = new Date();
  const since = new Date(+now - 60 * 60_000);
  const before = new Date(+now - minutes * 60_000);
  const rows = await prisma.$queryRaw<StalledShop[]>`
    WITH enabled AS MATERIALIZED (
      SELECT b.id, b.brand_name, b.application_id
      FROM brand b JOIN application a ON a.id = b.application_id
      WHERE b.deleted_at IS NULL AND b.cr_alerts_enabled AND a.deleted_at IS NULL
        AND a.order_webhook_created_at IS NOT NULL AND a.order_webhook_token_hash IS NOT NULL
        AND a.order_webhook_disabled_at IS NULL
    ), recent AS MATERIALIZED (
      SELECT e.application_id, e.app_shop_id, e.didi_shop_id, e.order_id, e.status, e.remote_errno
      FROM didi_order_webhook_event e
      WHERE e.application_id IN (SELECT application_id FROM enabled)
        AND e.created_at >= ${since} AND e.created_at <= ${before}
        AND e.type = 'orderNew' AND e.status IN ('failed', 'acceptance_skipped')
        AND e.accepted_count = 0 AND e.accepted_at IS NULL
    )
    SELECT s.id, b.brand_name AS "brandName", COALESCE(s.name, 'Tienda') AS name, s.app_shop_id AS "appShopId",
      COUNT(*) FILTER (WHERE e.remote_errno = 12011)::int AS shopper,
      COUNT(*) FILTER (WHERE e.remote_errno IS DISTINCT FROM 12011 AND e.status = 'acceptance_skipped')::int AS external,
      COUNT(*) FILTER (WHERE e.remote_errno IS DISTINCT FROM 12011 AND e.status = 'failed')::int AS automatic,
      MIN(o.event_time) AS oldest
    FROM recent e JOIN completion_rate_order o ON o.application_id = e.application_id AND o.order_id = e.order_id
    JOIN enabled b ON b.application_id = e.application_id
    JOIN shop s ON s.brand_id = b.id AND s.app_shop_id = e.app_shop_id AND s.deleted_at IS NULL
    WHERE o.terminal_time IS NULL AND o.status IN (100, 120, 130)
      AND o.event_time >= ${since} AND o.event_time <= ${before}
      AND (e.didi_shop_id IS NULL OR s.shop_id = e.didi_shop_id)
      AND (o.didi_shop_id IS NULL OR s.shop_id = o.didi_shop_id)
      AND (o.app_shop_id IS NULL OR s.app_shop_id = o.app_shop_id)
    GROUP BY s.id, b.brand_name
    HAVING COUNT(*) >= ${minimum}
    ORDER BY COUNT(*) DESC, MIN(o.event_time), s.id LIMIT 100
  `;
  if (!rows.length) return;
  const redis = await queue.client;
  redis.defineCommand('claimCrStall', { numberOfKeys: 1, lua: "return redis.call('set', KEYS[1], '1', 'EX', 3600, 'NX')" });
  const key = (id: string) => queue.toKey('cr:stall:' + id);
  const claimed: StalledShop[] = [];
  // An atomic, expiring claim keeps concurrent instances and restarts from
  // repeating an alert. Redis contains only shop UUIDs, never order details.
  for (const row of rows) {
    if (await redis.runCommand('claimCrStall', [key(row.id)])) claimed.push(row);
    if (claimed.length >= 8) break;
  }
  if (!claimed.length) return;
  const response = await fetch(url, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ text: stalledText(claimed, now, minutes) }),
    signal: AbortSignal.timeout(8_000), redirect: 'error',
  });
  await response.body?.cancel();
  if (!response.ok) {
    // HTTP rejection is explicit. Delay retries and retain the full TTL for
    // ambiguous transport failures that may have reached the destination.
    await Promise.all(claimed.map(row => redis.set(key(row.id), '1', { EX: 300 })));
    throw new Error('D-Chat did not accept the preventive alert');
  }
}
