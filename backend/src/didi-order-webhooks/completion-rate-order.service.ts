import { BadRequestException, Injectable, Logger, Optional } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Prisma } from '@prisma/client';
import { retryPoolWait } from '../prisma/pool-control';
import { PrismaService } from '../prisma/prisma.service';
import { resolveCancellationDetail } from './resolve-cancellation-detail';
import { OrderCreationOutboxService } from './order-creation-outbox.service';
import { CANCELLATION_STATUSES, FINISHED_STATUSES, ORDER_STATUSES, OrderStatus } from './order-status';

export { BAD_CANCELLATIONS } from './resolve-cancellation-detail';

export function isTerminal(status: number) {
  return FINISHED_STATUSES.has(status) || status === OrderStatus.CANCEL || CANCELLATION_STATUSES.has(status);
}

// event_time measures progress for open orders. A late orderNew may supply
// missing metadata, but a repeat or a duplicate status must not reset its age.
// Keep terminal handling unchanged, including refinement of generic cancellation.
export function canAdvanceLifecycle(previous: number, next: number) {
  if (next === OrderStatus.CREATED) return false;
  if (!isTerminal(previous)) return next !== previous;
  return isTerminal(next) && (next !== OrderStatus.CANCEL || previous === OrderStatus.CANCEL);
}

function timestamp(value: unknown): Date {
  if (!/^\d{1,10}$/.test(String(value))) throw new BadRequestException('Invalid order timestamp');
  const seconds = Number(value);
  if (seconds <= 0 || seconds > Date.now() / 1000 + 300) throw new BadRequestException('Invalid order timestamp');
  return new Date(seconds * 1000);
}
function id(value: unknown) {
  if ((typeof value !== 'string' && !Number.isSafeInteger(value)) || !/^\d{1,20}$/.test(String(value))) throw new BadRequestException('Invalid order identifier');
  return String(value);
}

export function parseLifecycle(root: Record<string, any>, appId: string) {
  if (!['orderNew', 'deliveryStatus', 'orderCancel'].includes(root.type)) throw new BadRequestException('Unsupported order event type');
  if (id(root.app_id) !== appId) throw new BadRequestException('Payload app_id does not match webhook application');
  const data = root.data;
  if (!data || typeof data !== 'object' || Array.isArray(data)) throw new BadRequestException('Invalid order data');
  const orderId = id(data.order_id);
  const eventTime = timestamp(root.timestamp);
  const info = root.type === 'orderNew' ? data.order_info : undefined;
  const status = root.type === 'orderNew' ? 100 : root.type === 'orderCancel' ? 170 : Number(data.delivery_status);
  if (!ORDER_STATUSES.has(status)) throw new BadRequestException('Invalid delivery_status');
  const appShopId = root.app_shop_id ?? info?.shop?.app_shop_id;
  if (appShopId != null && (typeof appShopId !== 'string' && !Number.isSafeInteger(appShopId) || !String(appShopId).trim() || String(appShopId).length > 200)) {
    throw new BadRequestException('Invalid app_shop_id');
  }
  return {
    orderId, status, eventTime,
    createdTime: info?.create_time ? timestamp(info.create_time) : root.type === 'orderNew' ? eventTime : null,
    appShopId: appShopId == null ? null : String(appShopId),
    didiShopId: info?.shop?.shop_id == null ? null : id(info.shop.shop_id),
    terminalTime: isTerminal(status) ? eventTime : null,
  };
}

@Injectable()
export class CompletionRateOrderService {
  private readonly logger = new Logger(CompletionRateOrderService.name);
  constructor(
    private readonly prisma: PrismaService,
    private readonly config: ConfigService,
    @Optional() private readonly creations?: OrderCreationOutboxService,
  ) {}

  async stageCreation(requestId: string, applicationId: string, appId: string,
    root: Record<string, unknown>, auditShopId: string | null, autoAccept: boolean) {
    const event = parseLifecycle(root, appId);
    if (this.creations) {
      try {
        await this.creations.stage(requestId, applicationId, event, auditShopId, autoAccept);
        return true;
      } catch (error) {
        if (error instanceof BadRequestException) throw error;
        this.logger.warn('CR receipt unavailable; using the original idempotent lifecycle write');
      }
    }
    // Mixed-version deployments and an unavailable receipt table keep the
    // previous durability and identity checks. Never retry an external POST.
    await this.record(applicationId, appId, root);
    return false;
  }

  async resolveAfterWebhook(application: { id: string; appId: string; appSecret: string }, root: Record<string, unknown>) {
    const data = root.data as Record<string, unknown>;
    const order = await this.prisma.completionRateOrder.findUnique({
      where: { applicationId_orderId: { applicationId: application.id, orderId: String(data.order_id) } },
    });
    if (!order || order.status !== OrderStatus.CANCEL) return false;
    const monitored = await this.prisma.brand.findFirst({ where: { applicationId: application.id, deletedAt: null,
      OR: [{ crAlertsEnabled: true }, { crAutoClosureEnabled: true }] }, select: { id: true } });
    if (!monitored) return false;
    return resolveCancellationDetail(this.prisma, this.config.getOrThrow('APP_SECRET_ENCRYPTION_KEY'), application, order);
  }

  async record(applicationId: string, appId: string, root: Record<string, unknown>) {
    const incoming = parseLifecycle(root, appId);
    const eligible = [...ORDER_STATUSES].filter(previous => canAdvanceLifecycle(previous, incoming.status));
    const advance = Prisma.sql`EXCLUDED.status <> 100 AND EXCLUDED.event_time >= prior.event_time
      AND prior.status = ANY(${eligible}::integer[])`;
    const original = Prisma.sql`VALUES
        (gen_random_uuid(), ${applicationId}::uuid, ${incoming.orderId},
         ${incoming.appShopId}, ${incoming.didiShopId}, ${incoming.status}::integer,
         ${incoming.createdTime}::timestamptz, ${incoming.eventTime}::timestamptz,
         ${incoming.terminalTime}::timestamptz, date_trunc('milliseconds', clock_timestamp()))`;

    // One statement, one connection. PostgreSQL checks the latest row under
    // the unique-key lock even when two events for the same order arrive together.
    // Keep updated_at at JS millisecond precision for exact cancellation claims.
    const write = (source: Prisma.Sql) => retryPoolWait(() => this.prisma.$executeRaw`
      INSERT INTO completion_rate_order AS prior
        (id, application_id, order_id, app_shop_id, didi_shop_id, status,
         created_time, event_time, terminal_time, updated_at)
      ${source}
      ON CONFLICT (application_id, order_id) DO UPDATE SET
        app_shop_id = COALESCE(prior.app_shop_id, EXCLUDED.app_shop_id),
        didi_shop_id = COALESCE(prior.didi_shop_id, EXCLUDED.didi_shop_id),
        created_time = COALESCE(prior.created_time, EXCLUDED.created_time),
        status = CASE WHEN ${advance} THEN EXCLUDED.status ELSE prior.status END,
        event_time = CASE WHEN ${advance} THEN EXCLUDED.event_time ELSE prior.event_time END,
        terminal_time = CASE WHEN ${advance} THEN COALESCE(prior.terminal_time, EXCLUDED.terminal_time)
                             ELSE prior.terminal_time END,
        updated_at = date_trunc('milliseconds', clock_timestamp())
      WHERE prior.app_shop_id IS NULL OR EXCLUDED.app_shop_id IS NULL
         OR prior.app_shop_id = EXCLUDED.app_shop_id
    `, 1);
    const withCreation = this.creations && root.type !== 'orderNew'
      ? this.creations.lifecycleSource(applicationId, incoming) : null;
    let affected: number;
    try {
      affected = await write(withCreation ?? original);
    } catch (error) {
      // PostgreSQL rejected the statement before execution: additive migration not installed yet.
      if (!withCreation || (error as { meta?: { code?: string } })?.meta?.code !== '42P01') throw error;
      affected = await write(original);
    }
    if (affected === 0) throw new BadRequestException('Order shop does not match previous event');
  }
}
