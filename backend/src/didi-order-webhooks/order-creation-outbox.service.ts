import { BadRequestException, Injectable, Logger } from '@nestjs/common';
import { Interval } from '@nestjs/schedule';
import { Prisma } from '@prisma/client';
import { retryPoolWait } from '../prisma/pool-control';
import { OpenCrPrismaService, OrderPrismaService } from '../prisma/prisma.service';
import type { parseLifecycle } from './completion-rate-order.service';

type Lifecycle = ReturnType<typeof parseLifecycle>;

@Injectable()
export class OrderCreationOutboxService {
  private readonly logger = new Logger(OrderCreationOutboxService.name);
  private draining = false;

  constructor(
    private readonly orders: OrderPrismaService,
    private readonly cr: OpenCrPrismaService,
  ) {}

  // Combine the existing shop_resolution audit update and the durable receipt.
  // The indexed identity check is non-locking. No CR mutation, Redis job,
  // delivery payload or confirmation credential is needed here.
  async stage(requestId: string, applicationId: string, event: Lifecycle, auditShopId: string | null, autoAccept: boolean) {
    if (event.status !== 100 || !event.createdTime) throw new BadRequestException('Invalid order creation');
    const count = await retryPoolWait(() => this.orders.$executeRaw`
      WITH queued AS (
        INSERT INTO didi_order_new_cr_outbox AS q
          (application_id, order_id, app_shop_id, didi_shop_id, created_time, event_time)
        SELECT ${applicationId}::uuid, ${event.orderId}, ${event.appShopId}, ${event.didiShopId},
               ${event.createdTime}::timestamptz, ${event.eventTime}::timestamptz
        WHERE NOT EXISTS (
          SELECT 1 FROM completion_rate_order
          WHERE application_id = ${applicationId}::uuid AND order_id = ${event.orderId}
            AND app_shop_id <> ${event.appShopId}::text
        )
        ON CONFLICT (application_id, order_id) DO UPDATE SET
          app_shop_id = COALESCE(q.app_shop_id, EXCLUDED.app_shop_id),
          didi_shop_id = COALESCE(q.didi_shop_id, EXCLUDED.didi_shop_id)
        WHERE q.conflict_at IS NULL AND (q.app_shop_id IS NULL OR EXCLUDED.app_shop_id IS NULL
          OR q.app_shop_id = EXCLUDED.app_shop_id)
        RETURNING 1
      )
      UPDATE didi_order_webhook_request SET
        stage = ${autoAccept ? 'shop_resolution' : 'validation'}::"DidiOrderWebhookRequestStage",
        order_id = ${event.orderId}, app_shop_id = ${auditShopId},
        didi_shop_id = ${event.didiShopId}, updated_at = CURRENT_TIMESTAMP
      WHERE id = ${requestId}::uuid AND application_id = ${applicationId}::uuid
        AND type = 'orderNew' AND EXISTS (SELECT 1 FROM queued)
    `, 1);
    if (count !== 1) throw new BadRequestException('Order shop does not match previous event');
  }

  // deliveryStatus/orderCancel may arrive between receipt and drain. Fold the
  // queued creation into their existing upsert, using the original progress
  // clock. A late orderNew never supersedes a lifecycle already in PostgreSQL.
  lifecycleSource(applicationId: string, incoming: Lifecycle) {
    return Prisma.sql`
      SELECT gen_random_uuid(), e.application_id, e.order_id, COALESCE(q.app_shop_id, e.app_shop_id),
             q.didi_shop_id, CASE WHEN original.stale THEN 100 ELSE e.status END,
             q.created_time, CASE WHEN original.stale THEN q.event_time ELSE e.event_time END,
             CASE WHEN original.stale THEN NULL ELSE e.terminal_time END,
             date_trunc('milliseconds', clock_timestamp())
      FROM (VALUES (${applicationId}::uuid, ${incoming.orderId}::text, ${incoming.appShopId}::text,
                    ${incoming.status}::integer, ${incoming.eventTime}::timestamptz, ${incoming.terminalTime}::timestamptz))
        AS e(application_id, order_id, app_shop_id, status, event_time, terminal_time)
      LEFT JOIN didi_order_new_cr_outbox q
        ON q.application_id = e.application_id AND q.order_id = e.order_id AND q.conflict_at IS NULL
      CROSS JOIN LATERAL (
        SELECT q.event_time IS NOT NULL AND (q.event_time > e.event_time OR e.status = 100) AND NOT EXISTS (
          SELECT 1 FROM completion_rate_order seen
          WHERE seen.application_id = e.application_id AND seen.order_id = e.order_id
        ) AS stale
      ) original
      WHERE q.app_shop_id IS NULL OR e.app_shop_id IS NULL OR q.app_shop_id = e.app_shop_id
    `;
  }

  // At most one short batch per process. Replicas skip each other's rows.
  // A failed transaction acknowledges nothing. Conflicts are kept for review.
  @Interval(5_000)
  async recover() {
    if (this.draining) return;
    this.draining = true;
    try {
      const conflicts = await this.cr.$transaction(async tx => {
        await tx.$queryRaw`SELECT set_config('lock_timeout', '100ms', true),
          set_config('statement_timeout', '1500ms', true)`;
        return tx.$executeRaw`
          WITH ready AS MATERIALIZED (
            SELECT * FROM didi_order_new_cr_outbox WHERE conflict_at IS NULL
            ORDER BY queued_at, application_id, order_id LIMIT 100 FOR UPDATE SKIP LOCKED
          ), applied AS (
            INSERT INTO completion_rate_order AS prior
              (id, application_id, order_id, app_shop_id, didi_shop_id, status,
               created_time, event_time, terminal_time, updated_at)
            SELECT gen_random_uuid(), application_id, order_id, app_shop_id, didi_shop_id,
                   100, created_time, event_time, NULL, date_trunc('milliseconds', clock_timestamp())
            FROM ready ORDER BY application_id, order_id
            ON CONFLICT (application_id, order_id) DO UPDATE SET
              app_shop_id = COALESCE(prior.app_shop_id, EXCLUDED.app_shop_id),
              didi_shop_id = COALESCE(prior.didi_shop_id, EXCLUDED.didi_shop_id),
              created_time = COALESCE(prior.created_time, EXCLUDED.created_time),
              updated_at = CASE WHEN prior.created_time IS NULL
                OR (prior.didi_shop_id IS NULL AND EXCLUDED.didi_shop_id IS NOT NULL)
                OR (prior.app_shop_id IS NULL AND EXCLUDED.app_shop_id IS NOT NULL)
                THEN EXCLUDED.updated_at ELSE prior.updated_at END
            WHERE prior.app_shop_id IS NULL OR EXCLUDED.app_shop_id IS NULL
              OR prior.app_shop_id = EXCLUDED.app_shop_id
            RETURNING application_id, order_id
          ), acknowledged AS (
            DELETE FROM didi_order_new_cr_outbox q USING applied a
            WHERE q.application_id = a.application_id AND q.order_id = a.order_id
          )
          UPDATE didi_order_new_cr_outbox q SET conflict_at = CURRENT_TIMESTAMP
          FROM ready r WHERE q.application_id = r.application_id AND q.order_id = r.order_id
            AND NOT EXISTS (SELECT 1 FROM applied a WHERE a.application_id = r.application_id AND a.order_id = r.order_id)
        `;
      }, { maxWait: 500, timeout: 2_500 });
      if (conflicts) this.logger.warn(`CR creation receipts retained for identity review: ${conflicts}`);
    } catch {
      this.logger.warn('CR creation receipt recovery deferred; the next batch will retry');
    } finally {
      this.draining = false;
    }
  }
}
