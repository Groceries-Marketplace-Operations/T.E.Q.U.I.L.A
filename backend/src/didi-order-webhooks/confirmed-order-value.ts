import { BadRequestException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import type { PrismaService } from '../prisma/prisma.service';
import type { ConfirmedOrderValueQueryDto } from './dto/confirmed-order-value-query.dto';
import { CANCELLATION_STATUSES, FINISHED_STATUSES, OrderStatus } from './order-status';

export interface OrderValueGroup {
  applicationId: string | null;
  applicationName: string | null;
  currency: string;
  orders: number;
  pricedOrders: number;
  value: string | null;
  average: string | null;
  completedOrders: number;
  completedValue: string | null;
  cancelledOrders: number;
  cancelledValue: string | null;
  unresolvedValue: string | null;
  realPriceOrders: number;
  realPrice: string | null;
  realPayPriceOrders: number;
  realPayPrice: string | null;
}

// The event is unique per application, order and type. Request logs expire after
// three days and can include two confirmations plus accepted delivery notices.
// First receipt is stable even when a second confirmation updates accepted_at.
export function confirmedOrderValueSql(query: ConfirmedOrderValueQueryDto) {
  if (query.from > query.to) throw new BadRequestException('from must not be later than to');
  const shop = query.shop?.trim();
  const cancelled = [OrderStatus.CANCEL, ...CANCELLATION_STATUSES];
  return Prisma.sql`
    WITH confirmed AS (
      SELECT e.application_id, a.app_name,
             coalesce(nullif(trim(e.order_currency), ''), '') AS currency,
             CASE WHEN nullif(trim(e.order_currency), '') IS NOT NULL THEN e.order_price_minor END AS price,
             CASE WHEN nullif(trim(e.order_currency), '') IS NOT NULL THEN e.real_price_minor END AS real_price,
             CASE WHEN nullif(trim(e.order_currency), '') IS NOT NULL THEN e.real_pay_price_minor END AS real_pay_price,
             c.status IN (${Prisma.join([...FINISHED_STATUSES])}) AS completed,
             c.status IN (${Prisma.join(cancelled)}) AS cancelled
      FROM didi_order_webhook_event e
      JOIN application a ON a.id = e.application_id
      LEFT JOIN completion_rate_order c
        ON c.application_id = e.application_id AND c.order_id = e.order_id
      WHERE e.type = 'orderNew' AND e.accepted_count > 0
        AND e.created_at >= (${query.from}::date::timestamp AT TIME ZONE 'America/Mexico_City')
        AND e.created_at < ((${query.to}::date + 1)::timestamp AT TIME ZONE 'America/Mexico_City')
        ${query.applicationId ? Prisma.sql`AND e.application_id = ${query.applicationId}::uuid` : Prisma.empty}
        ${query.country ? Prisma.sql`AND a.country = ${query.country}::"Country"` : Prisma.empty}
        ${shop ? Prisma.sql`AND (e.app_shop_id = ${shop} OR e.didi_shop_id = ${shop})` : Prisma.empty}
    )
    SELECT application_id AS "applicationId", app_name AS "applicationName", currency,
           count(*)::int AS orders,
           count(price)::int AS "pricedOrders",
           round(sum(price) / 100, 2)::text AS value,
           round(avg(price) / 100, 2)::text AS average,
           (count(*) FILTER (WHERE completed))::int AS "completedOrders",
           round((sum(price) FILTER (WHERE completed)) / 100, 2)::text AS "completedValue",
           (count(*) FILTER (WHERE cancelled))::int AS "cancelledOrders",
           round((sum(price) FILTER (WHERE cancelled)) / 100, 2)::text AS "cancelledValue",
           round((sum(price) FILTER (WHERE (completed OR cancelled) IS NOT TRUE)) / 100, 2)::text AS "unresolvedValue",
           count(real_price)::int AS "realPriceOrders",
           round(sum(real_price) / 100, 2)::text AS "realPrice",
           count(real_pay_price)::int AS "realPayPriceOrders",
           round(sum(real_pay_price) / 100, 2)::text AS "realPayPrice"
    FROM confirmed
    GROUP BY GROUPING SETS ((currency), (currency, application_id, app_name))
    ORDER BY currency, orders DESC, app_name, application_id
  `;
}

export async function confirmedOrderValue(
  db: Pick<PrismaService, '$queryRaw'>, query: ConfirmedOrderValueQueryDto,
) {
  const rows = await db.$queryRaw<OrderValueGroup[]>(confirmedOrderValueSql(query));
  return {
    from: query.from, to: query.to, timezone: 'America/Mexico_City',
    hasFulfilment: true,
    currencies: rows.filter(row => row.applicationId === null),
    applications: rows.filter(row => row.applicationId !== null),
  };
}
