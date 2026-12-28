import { createHash } from 'node:crypto';
import { BAD_CANCELLATIONS } from '../didi-order-webhooks/order-status';
import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Cron } from '@nestjs/schedule';
import { pools } from '../prisma/pool-control';
import { getStallSettings } from './cr-stall-settings';
import { recheckStall, stallCandidates, StallCandidate, stallEvidence, StallProof, verifyStall } from './cr-stall-closure';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { decrypt } from '../common/crypto.util';
import { DIDI_BASE, getAuthToken, parseJsonKeepingIds } from '../queue/handlers/didi-food.util';
import { ListStoreCrHistoryDto } from './dto/list-store-cr-history.dto';
import { classifyOrder, monitoringWindow, monitoringMinute } from './completion-rate.util';
import { closureDestination, operationalDay, storeCrDecision } from './store-cr.util';
import { openingFailure, verifyOpening } from './auto-open-verification';

function closureFailure(code: string | undefined, fallback: string) {
  if (code === '10101' || code === 'HTTP 401' || code === 'HTTP 403') return 'Autorización de tienda rechazada (' + code + '). Revisar vínculo con la aplicación.';
  if (code === '10005' || code === 'HTTP 429') return 'Límite temporal de consultas de DiDi (' + code + ').';
  if (/^HTTP (408|5\d\d)$/.test(code ?? '')) return 'Respuesta temporal de DiDi (' + code + ').';
  return fallback;
}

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
  private checkingStalls = false;
  private resumeAfter = '';
  private readonly warnedAt = new Map<string, number>();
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

  // This trigger is independent of completed orders and cancellations, and
  // never holds a connection while requesting auth or order details from DiDi.
  @Cron('35 * * * * *')
  async evaluateStalls(now = new Date()) {
    if (this.checkingStalls || !this.destination() || !monitoringMinute(now) || pools.orders.pressured) return;
    this.checkingStalls = true;
    try {
      const candidates = await stallCandidates(this.prisma, now);
      const start = candidates.findIndex(c => c.shopId === this.resumeAfter) + 1;
      const deadline = Date.now() + 50_000;
      for (let i = 0; i < candidates.length; i++) {
        if (Date.now() >= deadline || pools.orders.pressured || !monitoringMinute(new Date())) break;
        const candidate = candidates[(start + i) % candidates.length];
        this.resumeAfter = candidate.shopId;
        try {
          const app = await this.prisma.application.findFirst({ where: { id: candidate.applicationId, ...readyApplication } });
          if (!app) continue;
          const token = await getAuthToken(app.appId, decrypt(app.appSecret, this.config.getOrThrow('APP_SECRET_ENCRYPTION_KEY')),
            candidate.appShopId, AbortSignal.timeout(12_000));
          const proof = await verifyStall(token, candidate, candidate.appShopId, candidate.operationalStart);
          if (!proof) continue;
          const id = await this.requestStallClosure(candidate, proof);
          if (id) await this.close(id, { proof, token });
        } catch {
          this.logger.warn(`Stalled-order check inconclusive for shop ${candidate.shopId}; will retry`);
          await this.warnUnverified(candidate);
        }
      }
    } catch {
      this.logger.error('Stalled-order scan failed; normal CR monitoring remains independent');
    } finally { this.checkingStalls = false; }
  }

  private async warnUnverified(candidate: StallCandidate) {
    const url = this.destination();
    const now = Date.now();
    for (const [id, sent] of this.warnedAt) if (now - sent >= 3600_000) this.warnedAt.delete(id);
    if (!url || this.warnedAt.has(candidate.shopId)) return;
    this.warnedAt.set(candidate.shopId, now);
    try {
      const text = `⚠️ Verificación de pedidos sin avance pendiente\nTienda ${candidate.appShopId} · Shop ID ${candidate.stallShopId}\nNo se confirmó el estado de la revisión. Consultar DiDi. Tequila volverá a revisar la tienda.`;
      const response = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ text }), signal: AbortSignal.timeout(5000), redirect: 'error' });
      await response.body?.cancel();
      if (!response.ok) throw new Error('Notification rejected');
    } catch { this.logger.warn('Could not deliver stall check warning'); }
  }

  private async requestStallClosure(candidate: StallCandidate, proof: StallProof) {
    const { shopId, brandId, applicationId, appShopId, operationalStart } = candidate;
    return this.prisma.$transaction(async tx => {
      await tx.$executeRaw`SET LOCAL lock_timeout = '5s'`;
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(CAST(${brandId} AS text), 0))`;
      const shop = await tx.shop.findFirst({ where: { id: shopId, brandId, appShopId, shopId: candidate.stallShopId, deletedAt: null,
        brand: { crAutoClosureEnabled: true, deletedAt: null, applicationId, application: readyApplication } }, include: { brand: true } });
      const time = new Date();
      if (!shop || !this.destination() || !monitoringMinute(time)) return;
      const day = operationalDay(shop.brand.country, time);
      if (+day.start !== +operationalStart) return;
      const previous = await tx.storeCrClosure.findUnique({ where: { shopId_operationalStart: { shopId, operationalStart } } });
      if (previous && previous.status !== 'suppressed') return;
      const evidence = await this.currentStall(tx, shop, proof, candidate);
      if (!evidence) return;
      const orders = await tx.completionRateOrder.findMany({ where: { applicationId, terminalTime: { gte: day.start, lt: time },
        OR: [{ appShopId, OR: [{ didiShopId: null }, { didiShopId: shop.shopId }] }, { appShopId: null, didiShopId: shop.shopId }] } });
      const { decision, snapshot, unknown } = evaluateStore(orders, shop.brand);
      const orderIds = { ...snapshot.orderIds, ...evidence };
      await tx.storeCrDecision.create({ data: { brandId, shopId, windowStart: day.start, windowEnd: time, ...snapshot,
        unknown, completionRate: decision.cr, orderIds, reason: 'closure_requested' } });
      // The existing closure column is NOT NULL. With no finished orders the
      // decision stores null and the UI/notice show no calculated rate.
      const data = { brandId, shopId, applicationId, appShopId, brandName: shop.brand.brandName,
        shopName: shop.name ?? appShopId, operationalStart, blockedUntil: day.end, evaluatedAt: time,
        completionRate: decision.cr ?? 0, ...snapshot, orderIds };
      const saved = previous
        ? await tx.storeCrClosure.update({ where: { id: previous.id }, data: { ...data, status: 'pending', attempts: 0,
          error: null, notificationStatus: 'waiting', notificationAttempts: 0, notificationUpdatedAt: null, notifiedAt: null } })
        : await tx.storeCrClosure.create({ data });
      return saved.id;
    }, { timeout: 15_000 });
  }

  private async currentStall(tx: Prisma.TransactionClient, shop: { shopId: string; brand: { id: string; crAutoClosureEnabled: boolean } },
    proof: StallProof, scope: { applicationId: string; appShopId: string; operationalStart: Date }) {
    const settings = await getStallSettings(tx, shop.brand);
    if (!settings.crStallClosureEnabled || proof.evidence.stallShopId !== shop.shopId
      || settings.crStallMinutes !== proof.evidence.stallMinutes || settings.crStallMinOrders !== proof.evidence.stallMinimum) return null;
    return recheckStall(tx, proof, scope);
  }

  async processPending(now = new Date()) {
    // A process may have died after the write reached DiDi. Protect the store
    // and require a current, positive OPEN reading before any further OFF.
    await this.prisma.storeCrClosure.updateMany({ where: { status: 'closing', updatedAt: { lt: new Date(now.getTime() - 120_000) } },
      data: { status: 'unknown', error: 'Cierre interrumpido; resultado remoto sin confirmar' } });
    await this.prisma.storeCrClosure.updateMany({ where: { status: { in: ['failed', 'unknown'] }, attempts: { gte: 3 },
      blockedUntil: { gt: now }, notificationStatus: 'waiting' },
      data: { notificationStatus: 'pending' } });
    await this.prisma.storeCrClosure.updateMany({ where: { status: 'unknown', blockedUntil: { lte: now }, notificationStatus: 'waiting' },
      data: { notificationStatus: 'pending' } });
    await this.prisma.storeCrClosure.updateMany({ where: { status: { in: ['pending', 'failed'] }, blockedUntil: { lte: now }, attempts: { lt: 3 } },
      data: { status: 'expired', error: 'El día operativo terminó antes de confirmar el cierre' } });
    if (!monitoringWindow(now, 'store') || pools.orders.pressured) return;
    const pending = await this.prisma.storeCrClosure.findMany({ where: { status: { in: ['pending', 'failed', 'unknown'] },
      attempts: { lt: 3 }, blockedUntil: { gt: now } }, orderBy: { createdAt: 'asc' }, take: 20, select: { id: true, brandId: true } });
    // Parallel requests for the same brand would compete for the same exclusive
    // lock and could consume a retry without reaching the provider.
    const queue = pending.slice();
    while (queue.length) {
      if (pools.orders.pressured) break;
      const first = queue.shift()!;
      const other = queue.findIndex(row => row.brandId !== first.brandId);
      const batch = other === -1 ? [first] : [first, ...queue.splice(other, 1)];
      const results = await Promise.allSettled(batch.map(row => this.close(row.id)));
      if (results.some(r => r.status === 'rejected')) this.logger.warn('Pending CR closure could not be processed; will retry');
    }
  }

  async close(id: string, prepared?: { proof: StallProof; token: string }) {
    const row = await this.prisma.storeCrClosure.findUnique({ where: { id }, include: { shop: { select: { shopId: true } } } });
    if (!row || !['pending', 'failed', 'unknown'].includes(row.status) || row.attempts >= 3 || row.blockedUntil <= new Date()) return;
    const attempt = row.attempts + 1;
    const expected = { id, status: row.status, attempts: row.attempts, updatedAt: row.updatedAt };
    let claimed = false;
    let attempted: Prisma.StoreCrClosureUpdateManyMutationInput | undefined;
    const priorUnknown = row.status === 'unknown';
    try {
      const app = await this.prisma.application.findFirst({ where: { id: row.applicationId, ...readyApplication } });
      if (!app) throw new Error('Application unavailable');
      const token = prepared?.token ?? await getAuthToken(app.appId, decrypt(app.appSecret, this.config.getOrThrow('APP_SECRET_ENCRYPTION_KEY')), row.appShopId, AbortSignal.timeout(15_000));
      const stall = stallEvidence(row.orderIds);
      // For crash recovery or a new attempt, never reuse a past status check.
      const proof = stall && (prepared?.proof ?? await verifyStall(token, stall, row.appShopId, row.operationalStart));
      if (pools.orders.pressured) return;
      const readback = row.status !== 'pending' || row.attempts > 0
        ? await verifyOpening({ shopId: row.shop.shopId, appShopId: row.appShopId }, token) : null;
      const checkedAt = Date.now();
      if (pools.orders.pressured) return;
      // A crash during authentication or detail checks cannot have issued an OFF.
      // Claim only once ready and only if the same decision is still current.
      const claim = await this.prisma.storeCrClosure.updateMany({ where: expected,
        data: { status: 'closing', attempts: { increment: 1 }, error: null } });
      if (!claim.count) return;
      claimed = true;
      await this.prisma.$transaction(async tx => {
        const started = Date.now();
        await tx.$executeRaw`SET LOCAL lock_timeout = '5s'`;
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(CAST(${row.brandId} AS text), 0))`;
        const owned = await tx.storeCrClosure.findFirst({ where: { id, status: 'closing', attempts: attempt } });
        if (!owned) return;
        const shop = await tx.shop.findFirst({ where: { id: row.shopId, shopId: row.shop.shopId, appShopId: row.appShopId, deletedAt: null, brandId: row.brandId,
          brand: { deletedAt: null, crAutoClosureEnabled: true, applicationId: row.applicationId, application: readyApplication } }, include: { brand: true } });
        const time = new Date();
        if (!shop || !this.destination() || !monitoringWindow(time, 'store') || row.blockedUntil <= time
          || operationalDay(shop.brand.country, time).start.getTime() !== row.operationalStart.getTime()) {
          await tx.storeCrClosure.update({ where: { id }, data: { status: priorUnknown ? 'unknown' : 'suppressed',
            notificationStatus: priorUnknown && attempt >= 3 ? 'pending' : 'waiting',
            error: 'Configuración, aplicación o día operativo ya no permite cerrar' } });
          return;
        }
        if (readback?.outcome === 'closed') {
          // An observation cannot prove that Tequila's earlier request caused the closure.
          await tx.storeCrClosure.update({ where: { id }, data: { status: 'observed_closed', closedAt: null,
            error: null, notificationStatus: 'pending' } });
          return;
        }
        const orders = await tx.completionRateOrder.findMany({ where: { applicationId: row.applicationId,
          terminalTime: { gte: row.operationalStart, lt: time },
          OR: [{ appShopId: row.appShopId, OR: [{ didiShopId: null }, { didiShopId: shop.shopId }] }, { appShopId: null, didiShopId: shop.shopId }] } });
        const { decision, snapshot } = evaluateStore(orders, shop.brand);
        const evidence = proof && monitoringMinute(time) && await this.currentStall(tx, shop, proof, row);
        if (decision.reason !== 'closure_requested' && !evidence) {
          await tx.storeCrClosure.update({ where: { id }, data: { status: priorUnknown ? 'unknown' : 'suppressed',
            notificationStatus: priorUnknown && attempt >= 3 ? 'pending' : 'waiting',
            error: stall ? 'La tienda ya no cumple la regla de pedidos sin avance' : `Revalidación: ${decision.reason}` } });
          return;
        }
        if (readback && (readback.outcome !== 'opened' || Date.now() - checkedAt > 10_000)) {
          const problem = readback.reason === 'identity' ? 'La identidad de la tienda no coincide.'
            : closureFailure(readback.code, 'No se confirmó que la tienda esté abierta.');
          await tx.storeCrClosure.update({ where: { id }, data: {
            status: priorUnknown ? 'unknown' : 'failed', notificationStatus: attempt >= 3 ? 'pending' : 'waiting',
            error: problem + ' No se repitió la solicitud de cierre.',
          } });
          return;
        }
        // Leave room for the bounded provider write and commit in the 25s lease.
        if (Date.now() - started > 10_000) throw new Error('Closing permit expired');
        attempted = { ...snapshot, completionRate: decision.cr ?? 0, evaluatedAt: time,
          ...(evidence && { orderIds: { ...snapshot.orderIds, ...evidence } }) };
        const response = await fetch(`${DIDI_BASE}/v1/shop/shop/setStatus`, { method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ auth_token: token, biz_status: 2, auto_switch: 2 }), signal: AbortSignal.timeout(8_000), redirect: 'error' });
        const body = parseJsonKeepingIds(await response.text());
        if (response.status >= 500 || response.status === 408) throw new Error('Ambiguous provider response');
        const confirmed = response.ok && body.errno === 0;
        // An explicit provider error is a failed request; a missing errno is ambiguous.
        if (response.ok && typeof body.errno !== 'number') throw new Error('Invalid provider response');
        await tx.storeCrClosure.update({ where: { id }, data: {
          status: confirmed ? 'closed' : priorUnknown ? 'unknown' : 'failed', closedAt: confirmed ? new Date() : null,
          error: confirmed ? null : closureFailure([401, 403, 429].includes(response.status) ? 'HTTP ' + response.status : String(body.errno),
            `DiDi rechazó el cierre (HTTP ${response.status}, errno ${Number(body.errno) || 'desconocido'})`),
          ...attempted,
          notificationStatus: confirmed || attempt >= 3 ? 'pending' : 'waiting',
        } });
      }, { maxWait: 5_000, timeout: 25_000 });
    } catch (error) {
      await this.prisma.storeCrClosure.updateMany({ where: claimed ? { id, status: 'closing', attempts: attempt } : expected, data: {
        ...(!claimed && { attempts: { increment: 1 } }),
        ...attempted,
        status: attempted || priorUnknown ? 'unknown' : 'failed',
        error: attempted ? 'Resultado remoto sin confirmar. Auto Open permanece bloqueado hasta terminar el día operativo.'
          : closureFailure(openingFailure(error, 'auth').code, 'No fue posible autenticar o preparar el cierre.'),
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
      const title = row.status === 'closed' ? '🔴 Cierre automático confirmado'
        : row.status === 'observed_closed' ? '🔴 DiDi reportó la tienda cerrada. No se repitió el cierre'
        : row.status === 'unknown' ? '⚠️ Cierre automático sin confirmar' : '⚠️ Cierre automático fallido';
      const exhausted = ['failed', 'unknown'].includes(row.status) && row.attempts >= 3
        ? '\nSe agotaron los 3 intentos. Verifica el estado en DiDi antes de actuar.' : '';
      const frontend = this.config.get<string>('FRONTEND_URL')?.replace(/\/$/, '');
      const streak = row.consecutiveLimit > 0 && (row.consecutiveCount ?? 0) >= row.consecutiveLimit;
      const stall = stallEvidence(row.orderIds);
      const reason = stall ? `${stall.stalled.length} pedidos sin avance por más de ${stall.stallMinutes} min (mínimo ${stall.stallMinimum})\nIDs: ${stall.stalled.slice(0, 5).join(', ')}${stall.stalled.length > 5 ? '…' : ''}`
        : streak ? `Cancelaciones consecutivas (${row.consecutiveCount}/${row.consecutiveLimit})` : 'CR bajo';
      const rate = row.completed + row.cancelled ? row.completionRate.toFixed(2) + '%' : 'Sin pedidos finalizados';
      const text = `${title} — ${row.brandName}\nMotivo: ${reason}\n\n${row.shopName} (${row.appShopId})\nCR: ${rate} · Umbral: ${row.threshold}%\nÓrdenes: ${row.completed + row.cancelled} · Completadas: ${row.completed} · Canceladas: ${row.cancelled}\nDía operativo desde: ${row.operationalStart.toISOString()}\nProtección de Auto Open hasta: ${row.blockedUntil.toISOString()}\n${row.error ?? ''}${frontend ? `\nHistorial: ${frontend}/integrations/completion-rate?brandId=${row.brandId}` : ''}`;
      try {
        const response = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ text: text + exhausted }), signal: AbortSignal.timeout(10_000), redirect: 'error' });
        if (!response.ok) throw new Error('D-Chat rejected');
        await this.prisma.storeCrClosure.update({ where: { id: row.id }, data: { notificationStatus: 'sent', notifiedAt: new Date(), notificationUpdatedAt: new Date() } });
      } catch {
        await this.prisma.storeCrClosure.update({ where: { id: row.id }, data: { notificationStatus: 'failed', notificationUpdatedAt: new Date() } });
      }
    }
  }
}
