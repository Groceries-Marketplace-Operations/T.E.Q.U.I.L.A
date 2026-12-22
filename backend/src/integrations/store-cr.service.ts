import { createHash } from 'node:crypto';
import { BAD_CANCELLATIONS } from '../didi-order-webhooks/order-status';
import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { decrypt } from '../common/crypto.util';
import { DIDI_BASE, getAuthToken, parseJsonKeepingIds } from '../queue/handlers/didi-food.util';
import { ListStoreCrHistoryDto } from './dto/list-store-cr-history.dto';
import { classifyOrder, monitoringWindow, monitoringMinute } from './completion-rate.util';
import { closureDestination, operationalDay, storeCrDecision } from './store-cr.util';

const readyApplication = { deletedAt: null, orderWebhookCreatedAt: { not: null }, orderWebhookTokenHash: { not: null }, orderWebhookDisabledAt: null };
type Order = { orderId: string; status: number; createdTime: Date | null; terminalTime: Date | null };
export function summarizeStoreOrders(orders: Order[]) {
  const result = { consecutiveCount: 0, completed: 0, cancelled: 0, unknown: 0, orderIds: { completed: [] as string[], cancelled: [] as string[], unknown: [] as string[] } };
  // Only terminal orders from this operational day are queried. Keep IDs as
  // strings, even when two provider timestamps coincide at second precision.
  const latestFirst = [...orders].sort((a, b) =>
    (b.terminalTime?.getTime() ?? 0) - (a.terminalTime?.getTime() ?? 0)
    || (b.createdTime?.getTime() ?? 0) - (a.createdTime?.getTime() ?? 0)
    || b.orderId.length - a.orderId.length || b.orderId.localeCompare(a.orderId));
  let consecutive = true;
  for (const order of latestFirst) {
    const category = classifyOrder(order);
    if (category !== 'cancelled') consecutive = false;
    if (consecutive) result.consecutiveCount++;
    if (category === 'excluded') continue;
    result[category]++;
    result.orderIds[category].push(order.orderId);
  }
  return result;
}

type ClosureRules = {
  crAutoClosureThreshold: number;
  crAutoClosureMinOrders: number;
  crAutoClosureConsecutiveCancellations: number;
};

function evaluateStore(orders: Order[], brand: ClosureRules) {
  const stats = summarizeStoreOrders(orders);
  const threshold = brand.crAutoClosureThreshold;
  const minOrders = brand.crAutoClosureMinOrders;
  const consecutiveLimit = brand.crAutoClosureConsecutiveCancellations;
  const decision = storeCrDecision(stats.completed, stats.cancelled, stats.unknown, threshold, minOrders,
    stats.consecutiveCount, consecutiveLimit);
  const snapshot = {
    threshold, minOrders, consecutiveLimit, consecutiveCount: stats.consecutiveCount,
    completed: stats.completed, cancelled: stats.cancelled, orderIds: stats.orderIds,
  };
  return { decision, snapshot, unknown: stats.unknown };
}

@Injectable()
export class StoreCrService {
  private readonly logger = new Logger(StoreCrService.name);
  constructor(private readonly prisma: PrismaService, private readonly config: ConfigService) {}

  destination() {
    return closureDestination(this.config.get<string>('DCHAT_URL'), this.config.get<string>('DCHAT_STORE_CLOSURE_GROUP_ID'));
  }

  async history(brandId: string, query: ListStoreCrHistoryDto = {}) {
    const pageSize = 100;
    const skip = ((query.page ?? 1) - 1) * pageSize;
    const search = query.search?.trim();
    const match = { contains: search, mode: 'insensitive' as const };
    const [decisions, closures] = await Promise.all([
      query.view === 'closures' ? [] : this.prisma.storeCrDecision.findMany({
        where: { brandId, ...(search && { shop: { OR: [{ name: match }, { appShopId: match }] } }) },
        orderBy: [{ windowEnd: 'desc' }, { id: 'desc' }], skip, take: pageSize + 1,
        include: { shop: { select: { name: true, appShopId: true } } },
      }),
      query.view === 'decisions' ? [] : this.prisma.storeCrClosure.findMany({
        where: { brandId, ...(search && { OR: [{ shopName: match }, { appShopId: match }] }) },
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }], skip, take: pageSize + 1,
      }),
    ]);
    return {
      decisions: decisions.slice(0, pageSize), closures: closures.slice(0, pageSize),
      hasMore: decisions.length > pageSize || closures.length > pageSize,
    };
  }

  private completedCut?: number;
  // Small process-local optimization only. Database keys still enforce idempotency
  // across restarts, overlapping workers and retries of partially completed cuts.
  private readonly snapshots = new Map<string, string>();
  private snapshotDate = '';

  async evaluate(end: Date) {
    if (this.completedCut === +end) return;
    const date = end.toISOString().slice(0, 10);
    if (date !== this.snapshotDate) {
      this.snapshots.clear();
      this.snapshotDate = date;
    }
    if (await this.evaluateShops(end)) this.completedCut = +end;
  }

  async evaluateRecent(now: Date, cut: Date) {
    // A new eligible cancellation may complete a streak before the next full
    // reconciliation. Restrict the lookup to indexed application + terminal time.
    const end = monitoringMinute(now);
    if (!end || +end <= +cut) return;
    const apps = await this.prisma.brand.findMany({
      where: { deletedAt: null, crAutoClosureEnabled: true, application: readyApplication },
      select: { applicationId: true }, distinct: ['applicationId'],
    });
    if (!apps.length) return;
    const changes = await this.prisma.completionRateOrder.findMany({
      where: {
        applicationId: { in: apps.map(a => a.applicationId!) },
        terminalTime: { gte: new Date(Math.max(+cut, +end - 120_000)), lt: end },
        status: { in: [...BAD_CANCELLATIONS] },
      },
      select: { applicationId: true, appShopId: true, didiShopId: true },
    });
    if (changes.length) await this.evaluateShops(end, changes);
  }

  private async evaluateShops(end: Date, changes?: { applicationId: string; appShopId: string | null; didiShopId: string | null }[]) {
    const affected = changes && new Set(changes.map(c => c.applicationId + (c.appShopId ? ':app:' + c.appShopId : ':shop:' + c.didiShopId)));
    const brands = await this.prisma.brand.findMany({
      where: { deletedAt: null, crAutoClosureEnabled: true, application: readyApplication,
        ...(changes && { applicationId: { in: [...new Set(changes.map(c => c.applicationId))] } }) },
      select: {
        id: true, brandName: true, applicationId: true, country: true,
        crAutoClosureThreshold: true, crAutoClosureMinOrders: true, crAutoClosureConsecutiveCancellations: true,
        shops: { where: { deletedAt: null, ...(changes && { OR: [
          { appShopId: { in: changes.flatMap(c => c.appShopId ? [c.appShopId] : []) } },
          { shopId: { in: changes.flatMap(c => c.didiShopId ? [c.didiShopId] : []) } },
        ] }) }, select: { id: true, appShopId: true, shopId: true, name: true } },
      },
    });
    let complete = true;
    for (const brand of brands) {
      try {
        const day = operationalDay(brand.country, end);
        const shops = brand.shops.filter(s => !affected || affected.has(brand.applicationId + ':app:' + s.appShopId)
          || affected.has(brand.applicationId + ':shop:' + s.shopId));
        if (!shops.length) continue;
        const orders = await this.prisma.completionRateOrder.findMany({ where: {
          applicationId: brand.applicationId!, terminalTime: { gte: day.start, lt: end },
          OR: [{ appShopId: { in: shops.map(s => s.appShopId) } }, { appShopId: null, didiShopId: { in: shops.map(s => s.shopId) } }],
        }, select: { orderId: true, appShopId: true, didiShopId: true, status: true, createdTime: true, terminalTime: true } });
        if (!orders.length) continue;
        const byAppShop = new Map(shops.map(shop => [shop.appShopId, shop]));
        const byDidiShop = new Map(shops.map(shop => [shop.shopId, shop]));
        const grouped = new Map<typeof shops[number], Order[]>();
        for (const order of orders) {
          const shop = order.appShopId ? byAppShop.get(order.appShopId) : byDidiShop.get(order.didiShopId ?? '');
          if (!shop || (order.didiShopId && order.didiShopId !== shop.shopId)) continue;
          const rows = grouped.get(shop) ?? [];
          rows.push(order);
          grouped.set(shop, rows);
        }
        if (!grouped.size) continue;
        const closures = await this.prisma.storeCrClosure.findMany({
          where: { brandId: brand.id, operationalStart: day.start, status: { not: 'suppressed' } }, select: { shopId: true },
        });
        const requested = new Set(closures.map(row => row.shopId));
        const history: Prisma.StoreCrDecisionCreateManyInput[] = [];
        const fingerprints: [string, string][] = [];
        for (const [shop, shopOrders] of grouped) {
          const { decision, snapshot, unknown } = evaluateStore(shopOrders, brand);
          const base = { brandId: brand.id, shopId: shop.id, windowStart: day.start, windowEnd: end,
            ...snapshot, unknown, completionRate: decision.cr };
          if (decision.reason !== 'closure_requested' || requested.has(shop.id)) {
            if (changes) continue;
            const reason = requested.has(shop.id) ? 'already_requested_today' : decision.reason;
            const fingerprint = createHash('sha256').update(JSON.stringify([+day.start, brand.id, brand.applicationId, reason, snapshot])).digest('hex');
            if (this.snapshots.get(shop.id) === fingerprint) continue;
            history.push({ ...base, reason });
            fingerprints.push([shop.id, fingerprint]);
            continue;
          }
          try {
            await this.prisma.$transaction(async tx => {
              // Only requests that could block Auto Open need this exclusive lock.
              // Re-read configuration and any concurrent closure while holding it.
              await tx.$executeRaw`SET LOCAL lock_timeout = '5s'`;
              await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(CAST(${brand.id} AS text), 0))`;
              const current = await tx.brand.findFirst({ where: { id: brand.id, deletedAt: null, crAutoClosureEnabled: true,
                applicationId: brand.applicationId, crAutoClosureThreshold: brand.crAutoClosureThreshold,
                crAutoClosureMinOrders: brand.crAutoClosureMinOrders,
                crAutoClosureConsecutiveCancellations: brand.crAutoClosureConsecutiveCancellations, application: readyApplication } });
              if (!current) return;
              const previous = await tx.storeCrClosure.findUnique({ where: { shopId_operationalStart: { shopId: shop.id, operationalStart: day.start } } });
              const reason = previous && previous.status !== 'suppressed' ? 'already_requested_today'
                : this.destination() ? 'closure_requested' : 'destination_unconfigured';
              await tx.storeCrDecision.create({ data: { ...base, reason } });
              if (reason !== 'closure_requested') return;
              const data = { brandId: brand.id, shopId: shop.id, applicationId: brand.applicationId!, appShopId: shop.appShopId,
                brandName: brand.brandName, shopName: shop.name ?? shop.appShopId, operationalStart: day.start, blockedUntil: day.end,
                evaluatedAt: end, completionRate: decision.cr!, ...snapshot };
              if (previous) {
                await tx.storeCrClosure.update({ where: { id: previous.id }, data: { ...data, status: 'pending', attempts: 0, error: null } });
              } else await tx.storeCrClosure.create({ data });
            }, { timeout: 15_000 });
            this.snapshots.delete(shop.id);
          } catch (error) {
            if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') continue;
            complete = false;
            this.logger.error(`CR decision could not be persisted for shop ${shop.id}; next cycle will retry`);
          }
        }
        // Never take a brand lock or retain a connection per healthy store.
        for (let offset = 0; offset < history.length; offset += 250) {
          await this.prisma.storeCrDecision.createMany({ data: history.slice(offset, offset + 250), skipDuplicates: true });
          for (const [id, fingerprint] of fingerprints.slice(offset, offset + 250)) this.snapshots.set(id, fingerprint);
        }
      } catch {
        complete = false;
        this.logger.error(`CR evaluation failed for brand ${brand.id}; continuing with the remaining brands`);
      }
    }
    return complete;
  }

  async processPending(now = new Date()) {
    // A process may have died after the write reached DiDi. Keep unknown results
    // blocking Auto Open, and retry only the idempotent OFF request in this day.
    await this.prisma.storeCrClosure.updateMany({ where: { status: 'closing', updatedAt: { lt: new Date(now.getTime() - 120_000) } },
      data: { status: 'unknown', error: 'Cierre interrumpido; resultado remoto sin confirmar' } });
    await this.prisma.storeCrClosure.updateMany({ where: { status: 'unknown', attempts: { gte: 3 }, notificationStatus: 'waiting' },
      data: { notificationStatus: 'pending' } });
    await this.prisma.storeCrClosure.updateMany({ where: { status: 'unknown', blockedUntil: { lte: now }, notificationStatus: 'waiting' },
      data: { notificationStatus: 'pending' } });
    await this.prisma.storeCrClosure.updateMany({ where: { status: { in: ['pending', 'failed'] }, blockedUntil: { lte: now } },
      data: { status: 'expired', error: 'El día operativo terminó antes de confirmar el cierre' } });
    if (!monitoringWindow(now, 'store')) return;
    const pending = await this.prisma.storeCrClosure.findMany({ where: { status: { in: ['pending', 'failed', 'unknown'] },
      attempts: { lt: 3 }, blockedUntil: { gt: now } }, orderBy: { createdAt: 'asc' }, take: 20, select: { id: true, brandId: true } });
    // Parallel requests for the same brand would compete for the same exclusive
    // lock and could consume a retry without reaching the provider.
    const queue = pending.slice();
    while (queue.length) {
      const first = queue.shift()!;
      const other = queue.findIndex(row => row.brandId !== first.brandId);
      const batch = other === -1 ? [first] : [first, ...queue.splice(other, 1)];
      const results = await Promise.allSettled(batch.map(row => this.close(row.id)));
      if (results.some(r => r.status === 'rejected')) this.logger.warn('Pending CR closure could not be processed; will retry');
    }
  }

  async close(id: string) {
    const row = await this.prisma.storeCrClosure.findUnique({ where: { id } });
    if (!row || !['pending', 'failed', 'unknown'].includes(row.status) || row.attempts >= 3 || row.blockedUntil <= new Date()) return;
    const attempt = row.attempts + 1;
    const claimed = await this.prisma.storeCrClosure.updateMany({ where: { id, status: row.status, attempts: row.attempts },
      data: { status: 'closing', attempts: { increment: 1 }, error: null } });
    if (!claimed.count) return;
    let attempted: Prisma.StoreCrClosureUpdateManyMutationInput | undefined;
    const priorUnknown = row.status === 'unknown';
    try {
      const app = await this.prisma.application.findFirst({ where: { id: row.applicationId, ...readyApplication } });
      if (!app) throw new Error('Application unavailable');
      const token = await getAuthToken(app.appId, decrypt(app.appSecret, this.config.getOrThrow('APP_SECRET_ENCRYPTION_KEY')), row.appShopId, AbortSignal.timeout(15_000));
      await this.prisma.$transaction(async tx => {
        const started = Date.now();
        await tx.$executeRaw`SET LOCAL lock_timeout = '5s'`;
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(CAST(${row.brandId} AS text), 0))`;
        const owned = await tx.storeCrClosure.findFirst({ where: { id, status: 'closing', attempts: attempt } });
        if (!owned) return;
        const shop = await tx.shop.findFirst({ where: { id: row.shopId, appShopId: row.appShopId, deletedAt: null, brandId: row.brandId,
          brand: { deletedAt: null, crAutoClosureEnabled: true, applicationId: row.applicationId, application: readyApplication } }, include: { brand: true } });
        const time = new Date();
        if (!shop || !this.destination() || !monitoringWindow(time, 'store') || row.blockedUntil <= time
          || operationalDay(shop.brand.country, time).start.getTime() !== row.operationalStart.getTime()) {
          await tx.storeCrClosure.update({ where: { id }, data: { status: priorUnknown ? 'unknown' : 'suppressed', error: 'Configuración, aplicación o día operativo ya no permite cerrar' } });
          return;
        }
        const orders = await tx.completionRateOrder.findMany({ where: { applicationId: row.applicationId,
          terminalTime: { gte: row.operationalStart, lt: time },
          OR: [{ appShopId: row.appShopId, OR: [{ didiShopId: null }, { didiShopId: shop.shopId }] }, { appShopId: null, didiShopId: shop.shopId }] } });
        const { decision, snapshot } = evaluateStore(orders, shop.brand);
        if (decision.reason !== 'closure_requested') {
          await tx.storeCrClosure.update({ where: { id }, data: { status: priorUnknown ? 'unknown' : 'suppressed', error: `Revalidación: ${decision.reason}` } });
          return;
        }
        // Leave room for the bounded provider write and commit in the 25s lease.
        if (Date.now() - started > 10_000) throw new Error('Closing permit expired');
        attempted = { ...snapshot, completionRate: decision.cr!, evaluatedAt: time };
        const response = await fetch(`${DIDI_BASE}/v1/shop/shop/setStatus`, { method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ auth_token: token, biz_status: 2, auto_switch: 2 }), signal: AbortSignal.timeout(8_000), redirect: 'error' });
        const body = parseJsonKeepingIds(await response.text());
        if (response.status >= 500) throw new Error('Ambiguous provider response');
        const confirmed = response.ok && body.errno === 0;
        // An explicit provider error is a failed request; a missing errno is ambiguous.
        if (response.ok && typeof body.errno !== 'number') throw new Error('Invalid provider response');
        await tx.storeCrClosure.update({ where: { id }, data: {
          status: confirmed ? 'closed' : priorUnknown ? 'unknown' : 'failed', closedAt: confirmed ? new Date() : null,
          error: confirmed ? null : `DiDi rechazó el cierre (HTTP ${response.status}, errno ${Number(body.errno) || 'desconocido'})`,
          ...attempted,
          notificationStatus: confirmed || attempt >= 3 ? 'pending' : 'waiting',
        } });
      }, { maxWait: 5_000, timeout: 25_000 });
    } catch {
      await this.prisma.storeCrClosure.updateMany({ where: { id, status: 'closing', attempts: attempt }, data: {
        ...attempted,
        status: attempted || priorUnknown ? 'unknown' : 'failed',
        error: attempted || priorUnknown ? 'Resultado remoto sin confirmar; Auto Open permanece bloqueado hasta terminar el día operativo' : 'No fue posible autenticar o preparar el cierre',
        notificationStatus: attempt >= 3 ? 'pending' : 'waiting',
      } });
    }
  }

  async notify() {
    const url = this.destination();
    if (!url) return;
    await this.prisma.storeCrClosure.updateMany({ where: { notificationStatus: 'sending', notificationUpdatedAt: { lt: new Date(Date.now() - 120_000) } },
      data: { notificationStatus: 'failed' } });
    const rows = await this.prisma.storeCrClosure.findMany({ where: { notificationStatus: { in: ['pending', 'failed'] }, notificationAttempts: { lt: 3 } }, take: 30, orderBy: { createdAt: 'asc' } });
    for (const row of rows) {
      const claimed = await this.prisma.storeCrClosure.updateMany({ where: { id: row.id, notificationStatus: row.notificationStatus, notificationAttempts: row.notificationAttempts },
        data: { notificationStatus: 'sending', notificationAttempts: { increment: 1 }, notificationUpdatedAt: new Date() } });
      if (!claimed.count) continue;
      const title = row.status === 'closed' ? '🔴 Cierre automático confirmado' : row.status === 'unknown' ? '⚠️ Cierre automático sin confirmar' : '⚠️ Cierre automático fallido';
      const frontend = this.config.get<string>('FRONTEND_URL')?.replace(/\/$/, '');
      const streak = row.consecutiveLimit > 0 && (row.consecutiveCount ?? 0) >= row.consecutiveLimit;
      const reason = streak ? `Cancelaciones consecutivas (${row.consecutiveCount}/${row.consecutiveLimit})` : 'CR bajo';
      const text = `${title} — ${row.brandName}\nMotivo: ${reason}\n\n${row.shopName} (${row.appShopId})\nCR: ${row.completionRate.toFixed(2)}% · Umbral: ${row.threshold}%\nÓrdenes: ${row.completed + row.cancelled} · Completadas: ${row.completed} · Canceladas: ${row.cancelled}\nDía operativo desde: ${row.operationalStart.toISOString()}\nProtección de Auto Open hasta: ${row.blockedUntil.toISOString()}\n${row.error ?? ''}${frontend ? `\nHistorial: ${frontend}/integrations/completion-rate?brandId=${row.brandId}` : ''}`;
      try {
        const response = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ text }), signal: AbortSignal.timeout(10_000), redirect: 'error' });
        if (!response.ok) throw new Error('D-Chat rejected');
        await this.prisma.storeCrClosure.update({ where: { id: row.id }, data: { notificationStatus: 'sent', notifiedAt: new Date(), notificationUpdatedAt: new Date() } });
      } catch {
        await this.prisma.storeCrClosure.update({ where: { id: row.id }, data: { notificationStatus: 'failed', notificationUpdatedAt: new Date() } });
      }
    }
  }
}
