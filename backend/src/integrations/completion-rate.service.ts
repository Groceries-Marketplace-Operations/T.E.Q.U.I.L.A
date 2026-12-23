import { InjectQueue } from '@nestjs/bullmq';
import { Queue } from 'bullmq';
import { alertStalledOrders, preventiveSettings } from './cr-stalled-orders';
import { Actor, changeHistory, recordChanges } from './brand-config-change';
import { getStallSettings, listStallSettings, resolveStallSettings, saveStallSettings } from './cr-stall-settings';
import { BadRequestException, Injectable, Logger, NotFoundException, Optional } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Cron } from '@nestjs/schedule';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { resolveCancellationDetail } from '../didi-order-webhooks/resolve-cancellation-detail';
import { ListStoreCrHistoryDto } from './dto/list-store-cr-history.dto';
import { UpdateCompletionRateDto } from './dto/update-completion-rate.dto';
import { BRAND_CR_INTERVAL_MS, classifyOrder, evaluateRate, monitoringWindow, monitoringMinute } from './completion-rate.util';
import { StoreCrService } from './store-cr.service';
import { closureDestination } from './store-cr.util';

const brandSelect = {
  id: true, brandName: true, country: true, applicationId: true,
  crAlertsEnabled: true, crBaselineCancelRate: true, crDeviationPoints: true, crMinOrders: true,
  crAutoClosureEnabled: true, crAutoClosureThreshold: true, crAutoClosureMinOrders: true,
  crAutoClosureConsecutiveCancellations: true,
  application: { select: { appName: true, deletedAt: true, orderWebhookCreatedAt: true, orderWebhookDisabledAt: true, orderWebhookTokenHash: true } },
  _count: { select: { shops: { where: { deletedAt: null } } } },
} satisfies Prisma.BrandSelect;

@Injectable()
export class CompletionRateService {
  private readonly logger = new Logger(CompletionRateService.name);
  private ticking = false;
  private closing = false;
  private refreshing = false;
  private brandRunning = false;
  private completedBrandCut?: number;
  private checkingStalls = false;
  private notifying = false;
  constructor(private readonly prisma: PrismaService, private readonly config: ConfigService,
    @Optional() private readonly storeCr?: StoreCrService,
    // Share the existing Redis client only for expiring alert deduplication keys.
    @Optional() @InjectQueue('auto-open') private readonly queue?: Queue) {}

  private destination() {
    const base = this.config.get<string>('DCHAT_URL');
    const group = this.config.get<string>('DCHAT_GROUP_ID');
    if (!base || !group) return null;
    try {
      const url = new URL(base + group);
      return url.protocol === 'https:' && !url.username && !url.password ? url.toString() : null;
    } catch { return null; }
  }

  async list() {
    const [brands, overrides] = await Promise.all([
      this.prisma.brand.findMany({ where: { deletedAt: null }, select: brandSelect, orderBy: { brandName: 'asc' } }),
      listStallSettings(this.prisma),
    ]);
    return { preventive: preventiveSettings(this.config), dchatConfigured: !!this.destination(), closureDchatConfigured: !!closureDestination(this.config.get<string>('DCHAT_URL'), this.config.get<string>('DCHAT_STORE_CLOSURE_GROUP_ID')), brands: brands.map(({ application, ...brand }) => ({
      ...brand, ...resolveStallSettings(brand, overrides), application: application ? { appName: application.appName } : null,
      webhookReady: !!application && !application.deletedAt && !!application.orderWebhookCreatedAt && !!application.orderWebhookTokenHash && !application.orderWebhookDisabledAt,
    })) };
  }

  async update(id: string, dto: UpdateCompletionRateDto, actor: Actor) {
    id = id.toLowerCase(); // Canonical UUID for the advisory lock and the settings key.
    await this.prisma.$transaction(async tx => {
      await tx.$executeRaw`SET LOCAL lock_timeout = '5s'`;
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(CAST(${id} AS text), 0))`;
      const brand = await tx.brand.findFirst({ where: { id, deletedAt: null }, select: brandSelect });
      if (!brand) throw new NotFoundException('Brand not found');
      const app = brand.application;
      const closureEnabled = dto.crAutoClosureEnabled ?? brand.crAutoClosureEnabled;
      if ((dto.crAlertsEnabled || closureEnabled) && (!app || app.deletedAt || !app.orderWebhookCreatedAt || !app.orderWebhookTokenHash || app.orderWebhookDisabledAt)) {
        throw new BadRequestException('Associate the brand with an application with an active DiDi Order Webhook first');
      }
      if (dto.crBaselineCancelRate + dto.crDeviationPoints > 100) throw new BadRequestException('Baseline plus deviation must not exceed 100%');
      if (dto.crAlertsEnabled && !this.destination()) throw new BadRequestException('Configure the shared D-Chat destination first');
      if (closureEnabled && !closureDestination(this.config.get<string>('DCHAT_URL'), this.config.get<string>('DCHAT_STORE_CLOSURE_GROUP_ID'))) {
        throw new BadRequestException('Configure the dedicated D-Chat group for store closures first');
      }
      const { crStallClosureEnabled, crStallMinOrders, crStallMinutes, ...brandData } = dto;
      const previous = await getStallSettings(tx, brand);
      const current = await saveStallSettings(tx, { id, crAutoClosureEnabled: closureEnabled }, previous,
        { crStallClosureEnabled, crStallMinOrders, crStallMinutes });
      const updated = await tx.brand.update({ where: { id }, data: brandData, select: brandSelect });
      await recordChanges(tx, 'cr', id, actor, { ...brand, ...previous }, { ...updated, ...current });
    }, { timeout: 15_000 });
    return { ok: true };
  }

  changes(brandId: string, page: number) {
    return changeHistory(this.prisma, 'cr', brandId, page);
  }

  history(brandId: string) {
    return this.prisma.completionRateRun.findMany({ where: { brandId }, orderBy: { windowEnd: 'desc' }, take: 100 });
  }

  storeHistory(brandId: string, query: ListStoreCrHistoryDto = {}) {
    return this.storeCr!.history(brandId, query);
  }

  // Generic cancellation events do not identify the responsible party. Resolve
  // them using the same DiDi order-detail endpoint as grocery_tools.
  private async resolveCancellations() {
    const brands = await this.prisma.brand.findMany({ where: { OR: [{ crAlertsEnabled: true }, { crAutoClosureEnabled: true }], deletedAt: null, applicationId: { not: null } }, select: { applicationId: true }, distinct: ['applicationId'] });
    if (!brands.length) return;
    const now = Date.now();
    const orders = await this.prisma.completionRateOrder.findMany({
      where: {
        status: 170, applicationId: { in: brands.map(b => b.applicationId!) },
        terminalTime: { gte: new Date(now - 26 * 60 * 60_000) },
        // Fresh cancellations already got an immediate lookup on receipt. Back
        // off unresolved provider codes rather than rotating them every minute.
        OR: [
          { terminalTime: { gte: new Date(now - 30 * 60_000) }, updatedAt: { lt: new Date(now - 2 * 60_000) } },
          { updatedAt: { lt: new Date(now - 30 * 60_000) } },
        ],
      },
      orderBy: { updatedAt: 'asc' }, take: 20,
    });
    for (let offset = 0; offset < orders.length; offset += 5) {
      await Promise.all(orders.slice(offset, offset + 5).map(async order => {
        // Rotate unresolved orders so one provider failure cannot starve later ones.
        const claim = await this.prisma.completionRateOrder.updateMany({
          where: { id: order.id, status: order.status, updatedAt: order.updatedAt }, data: { updatedAt: new Date() },
        });
        if (!claim.count) return;
        const app = await this.prisma.application.findFirst({ where: { id: order.applicationId, deletedAt: null, orderWebhookDisabledAt: null,
          brands: { some: { OR: [{ crAlertsEnabled: true }, { crAutoClosureEnabled: true }], deletedAt: null } } } });
        if (!app) return;
        try {
          await resolveCancellationDetail(this.prisma, this.config.getOrThrow('APP_SECRET_ENCRYPTION_KEY'), app, order);
        } catch { this.logger.warn('Could not resolve cancellation source; it remains marked as unknown'); }
      }));
    }
  }

  // A slow provider lookup or D-Chat notification must never postpone a
  // pending close. Stagger each independent, non-overlapping work stream.
  @Cron('0 * * * * *')
  async tick() {
    if (this.ticking) return;
    this.ticking = true;
    try {
      const now = new Date();
      const end = monitoringWindow(now, 'store');
      if (!end) return;
      try { await this.storeCr?.evaluateRecent(now, end); }
      catch { this.logger.warn('Recent cancellation check failed; full store reconciliation remains active'); }
      await this.storeCr?.evaluate(end);
    } catch { this.logger.error('Store CR reconciliation failed; will retry on the next tick'); }
    finally { this.ticking = false; }
  }

  @Cron('8 * * * * *')
  async dispatchClosures() {
    if (this.closing) return;
    this.closing = true;
    try { await this.storeCr?.processPending(); }
    catch { this.logger.error('Store CR closure processing failed; will retry on the next tick'); }
    finally { this.closing = false; }
  }

  @Cron('18 * * * * *')
  async refreshCancellations() {
    if (this.refreshing || !monitoringWindow(new Date())) return;
    this.refreshing = true;
    try { await this.resolveCancellations(); }
    catch { this.logger.warn('Could not refresh cancellation details; stores still use their recorded statuses'); }
    finally { this.refreshing = false; }
  }

  @Cron('30 * * * * *')
  async evaluateBrands() {
    if (this.brandRunning) return;
    this.brandRunning = true;
    try {
      const end = monitoringWindow(new Date());
      if (end && +end !== this.completedBrandCut && await this.evaluate(end)) this.completedBrandCut = +end;
    } catch { this.logger.warn('Brand CR evaluation failed; next tick will retry'); }
    finally { this.brandRunning = false; }
  }

  @Cron('40 * * * * *')
  async notify() {
    if (this.notifying) return;
    this.notifying = true;
    try {
      const work = await Promise.allSettled([this.storeCr?.notify(), this.deliver()]);
      if (work.some(result => result.status === 'rejected')) this.logger.error('CR notification delivery failed; will retry on the next tick');
    } finally { this.notifying = false; }
  }

  @Cron('50 */2 * * * *')
  async checkStalledOrders() {
    const url = this.destination();
    if (!url || !this.queue || this.checkingStalls || !monitoringMinute(new Date())) return;
    this.checkingStalls = true;
    try { await alertStalledOrders(this.prisma, this.config, this.queue, url); }
    catch { this.logger.warn('Preventive order alert failed; normal CR monitoring is independent'); }
    finally { this.checkingStalls = false; }
  }

  async evaluate(end: Date) {
    const start = new Date(end.getTime() - BRAND_CR_INTERVAL_MS);
    let complete = true;
    const brands = await this.prisma.brand.findMany({ where: { deletedAt: null, crAlertsEnabled: true,
      application: { deletedAt: null, orderWebhookCreatedAt: { not: null }, orderWebhookTokenHash: { not: null }, orderWebhookDisabledAt: null } },
      include: { shops: { where: { deletedAt: null }, select: { appShopId: true, shopId: true, name: true } } },
    });
    for (const brand of brands) {
      const existing = await this.prisma.completionRateRun.findUnique({ where: { brandId_windowEnd: { brandId: brand.id, windowEnd: end } } });
      if (existing) continue;
      const orders = await this.prisma.completionRateOrder.findMany({ where: {
        applicationId: brand.applicationId!, terminalTime: { gte: start, lt: end },
        OR: [{ appShopId: { in: brand.shops.map(s => s.appShopId) } }, { appShopId: null, didiShopId: { in: brand.shops.map(s => s.shopId) } }],
      } });
      const appShops = new Map(brand.shops.map(s => [s.appShopId, s]));
      const didiShops = new Map(brand.shops.map(s => [s.shopId, s]));
      let completed = 0, cancelled = 0, unknown = 0;
      const orderIds = { completed: [] as string[], cancelled: [] as string[], unknown: [] as string[] };
      const cancelledIds = orderIds.cancelled;
      const shops = new Map<string, { completed: number; cancelled: number }>();
      for (const order of orders) {
        const shop = order.appShopId ? appShops.get(order.appShopId) : didiShops.get(order.didiShopId ?? '');
        if (!shop || (order.didiShopId && order.didiShopId !== shop.shopId)) continue;
        const category = classifyOrder(order);
        if (category === 'unknown') { unknown++; orderIds.unknown.push(order.orderId); continue; }
        if (category === 'excluded') continue;
        const key = `${shop.name ?? shop.appShopId} (${shop.appShopId})`;
        const counts = shops.get(key) ?? { completed: 0, cancelled: 0 };
        counts[category]++;
        shops.set(key, counts);
        if (category === 'completed') { completed++; orderIds.completed.push(order.orderId); }
        else { cancelled++; cancelledIds.push(order.orderId); }
      }
      const rate = evaluateRate(completed, cancelled, brand.crBaselineCancelRate, brand.crDeviationPoints, brand.crMinOrders);
      // An unresolved cancellation can only be counted or excluded. It cannot
      // undo an alert already justified by the known orders.
      const alert = rate.alert;
      if (unknown && !alert && Date.now() < end.getTime() + BRAND_CR_INTERVAL_MS - 60_000) {
        complete = false;
        continue;
      }
      const shopText = [...shops].sort((a, b) => a[1].completed / (a[1].completed + a[1].cancelled) - b[1].completed / (b[1].completed + b[1].cancelled))
        .map(([name, c]) => `${name}: ${c.completed + c.cancelled} órdenes, CR ${(100 * c.completed / (c.completed + c.cancelled)).toFixed(2)}%`).join('\n');
      const message = alert ? `⚠️ Incremento anormal en el Cancel Rate de ${brand.brandName} ⚠️\n\nCompletion Rate Actual: ${rate.completionRate}%\nCancel Rate Actual: ${(100 - rate.completionRate!).toFixed(2)}%\nÓrdenes calculadas: ${rate.total}\nPendientes fuera del cálculo: ${unknown}\nVentana: ${start.toLocaleString('es-MX', { timeZone: 'America/Mexico_City' })} – ${end.toLocaleString('es-MX', { timeZone: 'America/Mexico_City' })} (CDMX)\n\nTiendas afectadas:\n${shopText}\n\nOrder IDs con cancelación:\n${cancelledIds.join('\n')}` : null;
      try {
        await this.prisma.completionRateRun.create({ data: { brandId: brand.id, windowEnd: end, completed, cancelled, unknown, orderIds,
          completionRate: rate.completionRate, baseline: brand.crBaselineCancelRate, deviation: brand.crDeviationPoints, minOrders: brand.crMinOrders,
          status: alert ? 'pending' : unknown ? 'incomplete' : rate.total < brand.crMinOrders ? 'insufficient_orders' : 'healthy', message } });
      } catch (error) {
        if (!(error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002')) throw error;
      }
    }
    return complete;
  }

  async deliver() {
    const url = this.destination();
    if (!url) return;
    await this.prisma.completionRateRun.updateMany({ where: { status: { in: ['pending', 'failed'] }, brand: { OR: [
      { crAlertsEnabled: false }, { deletedAt: { not: null } }, { applicationId: null },
      { application: { OR: [{ deletedAt: { not: null } }, { orderWebhookDisabledAt: { not: null } }, { orderWebhookTokenHash: null }] } },
    ] } }, data: { status: 'suppressed', error: 'Brand monitoring or application webhook is disabled' } });
    // Recover a delivery interrupted by a process restart. D-Chat does not expose
    // idempotency keys, so a crash after provider acceptance may repeat a message.
    await this.prisma.completionRateRun.updateMany({ where: { status: 'sending', updatedAt: { lt: new Date(Date.now() - 120_000) } }, data: { status: 'failed', error: 'Delivery interrupted' } });
    const runs = await this.prisma.completionRateRun.findMany({ where: { status: { in: ['pending', 'failed'] }, attempts: { lt: 3 } }, take: 50, orderBy: { windowEnd: 'asc' } });
    for (const run of runs) {
      const claimed = await this.prisma.completionRateRun.updateMany({ where: { id: run.id, status: run.status, attempts: run.attempts }, data: { status: 'sending', attempts: { increment: 1 } } });
      if (!claimed.count) continue;
      try {
        const response = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ text: run.message }), signal: AbortSignal.timeout(10_000), redirect: 'error' });
        if (!response.ok) throw new Error(`D-Chat HTTP ${response.status}`);
        await this.prisma.completionRateRun.update({ where: { id: run.id }, data: { status: 'sent', sentAt: new Date(), error: null } });
      } catch {
        await this.prisma.completionRateRun.update({ where: { id: run.id }, data: { status: 'failed', error: 'D-Chat delivery failed or timed out' } });
      }
    }
  }
}
