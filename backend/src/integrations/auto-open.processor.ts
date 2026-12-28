import { InjectQueue, Processor, WorkerHost } from '@nestjs/bullmq';
import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { AutoOpenStatus, Prisma } from '@prisma/client';
import { Job, Queue } from 'bullmq';
import { PrismaService } from '../prisma/prisma.service';
import {
  BATCH_SIZE,
  COOLDOWN_BATCH_MS,
  getAuthToken,
  sleep,
} from '../queue/handlers/didi-food.util';
import { WebhookSenderService } from '../webhooks/webhook-sender.service';
import { AutoOpenIssue, buildAutoOpenCountryNotification, OPEN_ISSUES, stalledOpeningNotice } from './auto-open-notification';
import { OpeningEvidence, openingFailure, openingSecret, requestOpening, verifyOpening } from './auto-open-verification';
import { AutoOpenLimits } from './auto-open-limits';
import { refreshOpeningCounts } from './auto-open-counts';
import { retryRead, yieldToOrders } from '../prisma/pool-control';
import { AutoOpenSelectionService } from './auto-open-selection.service';
import { OpeningTargetChanged, StoreOpeningGuardService } from './store-opening-guard.service';
import { isEmergencyConflict } from './store-emergency-status';
import { isCrClosureConflict } from './store-cr.util';

export { LIVE_AUTO_OPEN_EMERGENCY_STATUSES } from './auto-open-selection.service';

interface AutoOpenJobData {
  executionId: string;
  brandRunId?: string;
}

interface ShopError {
  shopId: string;
  appShopId: string;
  error: string;
}

export { buildAutoOpenCountryNotification } from './auto-open-notification';

export interface BrandLog {
  shopsUnverified?: number;
  shopsSkippedCrClosure?: number;
  brandName: string;
  shopsProcessed: number;
  shopsOpened: number;
  shopsWouldOpen: number;
  shopsSkippedEmergency: number;
  shopsFailed: number;
  blockedByEmergency?: boolean;
  error?: string;
  shopErrors?: ShopError[];
}

export function serializedShopErrors(value: Prisma.JsonValue): ShopError[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const errors = value.filter((item): item is Prisma.JsonObject => (
    item !== null && !Array.isArray(item) && typeof item === 'object'
  )).flatMap(item => (
    typeof item.shopId === 'string'
    && typeof item.appShopId === 'string'
    && typeof item.error === 'string'
      ? [{ shopId: item.shopId, appShopId: item.appShopId, error: item.error }]
      : []
  ));
  return errors.length ? errors : undefined;
}

const TERMINAL_BRAND_STATUSES: AutoOpenStatus[] = [
  AutoOpenStatus.done,
  AutoOpenStatus.partial_success,
  AutoOpenStatus.failed,
  AutoOpenStatus.cancelled,
];
export const MAX_RECORDED_SHOP_ERRORS = 20;

export function buildEmergencyProtection(emergencies: Array<{
  brandId: string;
  mode: string;
  targets: Array<{ shopId: string }>;
}>) {
  const blockedBrands = new Set(
    emergencies.filter(emergency => emergency.mode === 'all_brand').map(emergency => emergency.brandId),
  );
  const blockedShopsByBrand = new Map<string, Set<string>>();
  for (const emergency of emergencies.filter(emergency => emergency.mode === 'shop_list')) {
    const blocked = blockedShopsByBrand.get(emergency.brandId) ?? new Set<string>();
    emergency.targets.forEach(target => blocked.add(target.shopId));
    blockedShopsByBrand.set(emergency.brandId, blocked);
  }
  return { blockedBrands, blockedShopsByBrand };
}

@Injectable()
@Processor('auto-open', { concurrency: 3 })
export class AutoOpenProcessor extends WorkerHost {
  private readonly logger = new Logger(AutoOpenProcessor.name);
  readonly limits: AutoOpenLimits;

  constructor(
    private readonly prisma: PrismaService,
    private readonly config: ConfigService,
    private readonly webhooks: WebhookSenderService,
    @InjectQueue('auto-open') private readonly queue: Queue,
    private readonly selection: AutoOpenSelectionService,
    private readonly openingGuard: StoreOpeningGuardService,
    @InjectQueue('auto-open-verification') private readonly verificationQueue: Queue,
  ) {
    super();
    this.limits = new AutoOpenLimits(config.get<string>('AUTO_OPEN_AUTH_COOLDOWN_MINUTES'));
  }

  async process(job: Job<AutoOpenJobData>): Promise<void> {
    return this.processQueued(job, this.queue);
  }

  async processQueued(job: Job<AutoOpenJobData>, queue: Queue): Promise<void> {
    if (job.name === 'run-brand' && job.data.brandRunId) {
      await this.processBrand(job.data.executionId, job.data.brandRunId);
      return;
    }
    await this.prepareExecution(job.data.executionId, queue);
  }

  private async enqueueVerification(executionId: string) {
    try {
      await this.verificationQueue.add('verify-pool', { executionId }, {
        jobId: 'auto-open-verify-' + executionId,
        delay: 500, attempts: 3, backoff: { type: 'exponential', delay: 5000 },
        removeOnComplete: true, removeOnFail: true,
      });
    } catch {
      // The periodic recovery service reconciles running executions from durable checkpoints.
      this.logger.warn('Auto Open verification will be requeued by recovery for ' + executionId);
    }
  }

  async sendStaleNotification(executionId: string) {
    try {
      const run = await this.prisma.autoOpenExecution.findUnique({
        where: { id: executionId },
        select: { status: true, dryRun: true, heartbeatAt: true, startedAt: true,
          pool: { select: { id: true, webhookId: true, name: true, country: true } } },
      });
      const last = run?.heartbeatAt ?? run?.startedAt;
      const now = new Date();
      if (!run?.pool.webhookId || run.status !== 'running' || !last || now.getTime() - last.getTime() < 600_000) return;
      // Debounce across instances and recovery cycles, without writing PostgreSQL.
      const redis = await this.queue.client;
      redis.defineCommand('claimAutoOpenStall', {
        numberOfKeys: 1, lua: "return redis.call('set', KEYS[1], '1', 'EX', 1800, 'NX')",
      });
      if (!await redis.runCommand('claimAutoOpenStall', [this.queue.toKey('stale-notice:' + executionId)])) return;
      const payload = stalledOpeningNotice({
        executionId, poolId: run.pool.id, poolName: run.pool.name,
        country: run.pool.country, dryRun: run.dryRun,
        frontendUrl: this.config.get<string>('FRONTEND_URL') || 'http://localhost:5173',
      }, last, now);
      await this.webhooks.sendToWebhook(run.pool.webhookId, payload, { requireSuccess: true });
    } catch {
      this.logger.warn('Unable to send Auto Open inactivity notice for ' + executionId);
    }
  }

  async reconcileExecution(executionId: string): Promise<void> {
    const execution = await this.prisma.autoOpenExecution.findUnique({
      where: { id: executionId },
      include: {
        pool: { select: { id: true, name: true, country: true, webhookId: true } },
        brandRuns: { orderBy: [{ createdAt: 'asc' }, { id: 'asc' }] },
      },
    });
    if (!execution || execution.status !== AutoOpenStatus.running) return;

    const completed = execution.brandRuns.filter(run => TERMINAL_BRAND_STATUSES.includes(run.status)).length;
    const allComplete = execution.totalBrands === completed && completed === execution.brandRuns.length;
    if (allComplete && !execution.dryRun && !await refreshOpeningCounts(this.prisma, execution.brandRuns)) return;
    const brandsFailed = execution.brandRuns.filter(run => run.status !== AutoOpenStatus.done && TERMINAL_BRAND_STATUSES.includes(run.status)).length;
    const totalShops = execution.brandRuns.reduce((total, run) => total + run.totalShops, 0);
    const shopsOpened = execution.brandRuns.reduce((total, run) => total + run.shopsOpened, 0);
    const shopsWouldOpen = execution.brandRuns.reduce((total, run) => total + run.shopsWouldOpen, 0);
    const shopsSkippedEmergency = execution.brandRuns.reduce((total, run) => total + run.shopsSkippedEmergency, 0);
    const shopsSkippedCrClosure = execution.brandRuns.reduce((total, run) => total + (run.shopsSkippedCrClosure ?? 0), 0);
    const shopsFailed = execution.brandRuns.reduce((total, run) => total + run.shopsFailed, 0);
    const shopsUnverified = execution.brandRuns.reduce((n, run) => n + (run.shopsUnverified ?? 0), 0);
    const shopsPendingVerification = execution.brandRuns.reduce((n, run) => n + (run.shopsPendingVerification ?? 0), 0);
    const verify = allComplete && shopsPendingVerification > 0;
    const finished = allComplete && !verify;
    // A verifier may have committed shop results just before a restart. Repair
    // any stale summary before scheduling GETs for the true remaining shops.
    if (execution.verificationStartedAt && !finished) {
      if (verify) {
        if (execution.shopsPendingVerification !== shopsPendingVerification
          || execution.shopsOpened !== shopsOpened || execution.shopsFailed !== shopsFailed
          || execution.shopsUnverified !== shopsUnverified) {
          await this.prisma.autoOpenExecution.updateMany({
            where: { id: executionId, status: AutoOpenStatus.running, heartbeatAt: execution.heartbeatAt },
            data: { shopsPendingVerification, shopsOpened, shopsFailed, shopsUnverified, shopsSkippedEmergency,
              shopsSkippedCrClosure, brandsFailed, brandsCompleted: completed, totalShops },
          });
        }
        await this.enqueueVerification(executionId);
      }
      return;
    }
    // Weight the actual shop work. One large brand may still have thousands
    // of stores left even when almost all other brands have finished.
    const resolved = shopsOpened + shopsFailed + shopsUnverified + shopsSkippedEmergency
      + shopsSkippedCrClosure + (execution.dryRun ? shopsWouldOpen : 0);
    const progressPercent = finished ? 100
      : Math.min(99, Math.floor(100 * (resolved + shopsPendingVerification / 2) / Math.max(1, totalShops)));
    const logs = {
      mode: execution.dryRun ? 'dry_run' : 'live',
      brands: execution.brandRuns.map(run => ({
        brandName: run.brandName,
        shopsProcessed: run.shopsProcessed,
        shopsOpened: run.shopsOpened,
        shopsWouldOpen: run.shopsWouldOpen,
        shopsSkippedEmergency: run.shopsSkippedEmergency,
        shopsSkippedCrClosure: run.shopsSkippedCrClosure ?? 0,
        shopsFailed: run.shopsFailed,
        shopsUnverified: run.shopsUnverified ?? 0,
        ...(run.errorMessage ? { error: run.errorMessage } : {}),
        ...(serializedShopErrors(run.shopErrors) ? { shopErrors: serializedShopErrors(run.shopErrors) } : {}),
      })),
    } satisfies { mode: string; brands: BrandLog[] };

    const finalStatus = brandsFailed > 0 || shopsFailed > 0 || shopsUnverified > 0
      ? AutoOpenStatus.partial_success
      : AutoOpenStatus.done;
    const finishedAt = finished ? new Date() : null;
    const errorMessage = brandsFailed || shopsFailed || shopsUnverified
      ? `${brandsFailed} brand(s) with errors; ${shopsFailed} store opening(s) failed; ${shopsUnverified} unverified`
      : null;
    const updated = await this.prisma.autoOpenExecution.updateMany({
      where: {
        id: executionId, status: AutoOpenStatus.running,
        verificationStartedAt: execution.verificationStartedAt ?? null,
      },
      data: {
        ...(verify ? { verificationStartedAt: new Date(), currentBrand: null } : {}),
        shopsPendingVerification,
        brandsCompleted: completed,
        brandsFailed,
        totalShops,
        shopsOpened,
        shopsWouldOpen,
        shopsSkippedEmergency,
        shopsSkippedCrClosure,
        shopsFailed,
        shopsUnverified,
        progressPercent,
        // Recovery polls must not conceal a stalled worker.
        ...(finished || verify || completed > execution.brandsCompleted ? { heartbeatAt: new Date() } : {}),
        logs: logs as unknown as Prisma.InputJsonValue,
        ...(finished ? {
          status: finalStatus,
          finishedAt,
          currentBrand: null,
          errorMessage,
        } : {}),
      },
    });
    if (!updated.count) return;
    if (verify) await this.enqueueVerification(executionId);
    if (!finished) return;

    if (execution.pool.webhookId) {
      let causes: AutoOpenIssue[] = [];
      if (shopsFailed || shopsUnverified) {
        try {
          const counts = await this.prisma.autoOpenShopResult.groupBy({
            by: ['reason', 'code'],
            where: { brandRun: { executionId }, outcome: { in: OPEN_ISSUES } },
            _count: { _all: true },
          });
          causes = counts;
        } catch {
          this.logger.warn('Auto Open cause breakdown unavailable for ' + executionId);
        }
      }
      const notice = buildAutoOpenCountryNotification({
        executionId: execution.id, poolId: execution.pool.id, poolName: execution.pool.name,
        country: execution.pool.country, dryRun: execution.dryRun, status: finalStatus,
        totalBrands: execution.totalBrands, brandsCompleted: completed, totalShops,
        shopsOpened, shopsWouldOpen, shopsSkippedEmergency, shopsSkippedCrClosure,
        shopsFailed, shopsUnverified, startedAt: execution.startedAt, finishedAt,
        frontendUrl: this.config.get<string>('FRONTEND_URL') || 'http://localhost:5173',
        brandRuns: execution.brandRuns, causes,
      });
      await this.webhooks.sendToWebhook(execution.pool.webhookId, notice, { requireSuccess: true })
        .catch(() => this.logger.error('Auto Open notification not acknowledged for ' + executionId));
    }
    this.logger.log(
      `Auto Open ${executionId} ${execution.dryRun ? 'dry-run' : 'live'} finished: `
      + `${completed}/${execution.totalBrands} brands, ${shopsOpened} opened, ${shopsFailed} failed, `
      + `${shopsSkippedEmergency} protected by emergency, ${shopsSkippedCrClosure} protected by CR`,
    );
  }

  private async prepareExecution(executionId: string, queue: Queue): Promise<void> {
    const claimed = await this.prisma.autoOpenExecution.updateMany({
      where: { id: executionId, status: AutoOpenStatus.pending },
      data: {
        status: AutoOpenStatus.running,
        startedAt: new Date(),
        heartbeatAt: new Date(),
        errorMessage: null,
      },
    });
    if (!claimed.count) {
      const existing = await this.prisma.autoOpenExecution.findUnique({
        where: { id: executionId },
        select: { status: true },
      });
      if (existing?.status === AutoOpenStatus.running) await this.enqueuePendingBrandRuns(executionId, queue);
      return;
    }

    try {
      const execution = await this.prisma.autoOpenExecution.findUnique({
        where: { id: executionId },
        include: {
          pool: {
            include: {
              brands: {
                include: { brand: { select: { id: true, brandName: true, deletedAt: true,
                  _count: { select: { shops: { where: { deletedAt: null } } } },
                } } },
                orderBy: { brand: { brandName: 'asc' } },
              },
            },
          },
        },
      });
      if (!execution) throw new Error(`Execution ${executionId} not found`);
      this.assertRemoteWriteGates(execution.dryRun, execution.remoteWritesEnabled);

      const brands = execution.pool.brands.filter(item => !item.brand.deletedAt).map(item => item.brand);
      await this.prisma.$transaction([
        this.prisma.autoOpenBrandExecution.createMany({
          data: brands.map(brand => ({ executionId, brandId: brand.id, brandName: brand.brandName,
            totalShops: brand._count?.shops ?? 0 })),
          skipDuplicates: true,
        }),
        this.prisma.autoOpenExecution.update({
          where: { id: executionId },
          data: {
            totalBrands: brands.length,
            totalShops: brands.reduce((sum, brand) => sum + (brand._count?.shops ?? 0), 0),
            brandsCompleted: 0,
            brandsFailed: 0,
            progressPercent: brands.length ? 0 : 100,
            heartbeatAt: new Date(),
            ...(brands.length ? {} : {
              status: AutoOpenStatus.done,
              finishedAt: new Date(),
              logs: { mode: execution.dryRun ? 'dry_run' : 'live', brands: [] },
            }),
          },
        }),
      ]);
      if (brands.length) await this.enqueuePendingBrandRuns(executionId, queue);
    } catch (error) {
      const message = (error as Error).message;
      await this.prisma.autoOpenExecution.updateMany({
        where: { id: executionId, status: AutoOpenStatus.running },
        data: {
          status: AutoOpenStatus.failed,
          finishedAt: new Date(),
          heartbeatAt: new Date(),
          errorMessage: message,
          logs: { error: message },
        },
      });
      this.logger.error(`Auto Open execution ${executionId} could not be prepared: ${message}`);
      throw error;
    }
  }

  private async enqueuePendingBrandRuns(executionId: string, queue: Queue) {
    const runs = await this.prisma.autoOpenBrandExecution.findMany({
      where: { executionId, status: AutoOpenStatus.pending },
      // Start large brands while all three workers can still overlap.
      orderBy: [{ totalShops: 'desc' }, { id: 'asc' }],
      select: { id: true },
    });
    if (!runs.length) {
      await this.reconcileExecution(executionId);
      return;
    }
    await queue.addBulk(runs.map(run => ({
      name: 'run-brand',
      data: { executionId, brandRunId: run.id },
      opts: {
        jobId: `auto-open-brand-${run.id}`,
        attempts: 1,
        removeOnComplete: 500,
        removeOnFail: 500,
      },
    })));
  }

  private async processBrand(executionId: string, brandRunId: string): Promise<void> {
    const claimed = await this.prisma.autoOpenBrandExecution.updateMany({
      where: { id: brandRunId, executionId, status: AutoOpenStatus.pending },
      data: { status: AutoOpenStatus.running, startedAt: new Date(), finishedAt: null, errorMessage: null },
    });
    if (!claimed.count) return;

    try {
      const execution = await this.prisma.autoOpenExecution.findUnique({
        where: { id: executionId },
        select: { id: true, status: true, dryRun: true, remoteWritesEnabled: true, scheduledSlot: true, totalBrands: true },
      });
      const brandRun = await this.prisma.autoOpenBrandExecution.findUnique({
        where: { id: brandRunId },
        select: { brandId: true, brandName: true, shopErrors: true },
      });
      if (!execution || execution.status !== AutoOpenStatus.running || !brandRun) {
        await this.prisma.autoOpenBrandExecution.updateMany({
          where: { id: brandRunId, executionId, status: AutoOpenStatus.running },
          data: {
            status: AutoOpenStatus.cancelled,
            finishedAt: new Date(),
            errorMessage: 'Parent execution is no longer active',
          },
        });
        return;
      }
      this.assertRemoteWriteGates(execution.dryRun, execution.remoteWritesEnabled);

      const brand = await this.prisma.brand.findFirst({
        where: { id: brandRun.brandId, deletedAt: null },
        select: {
          id: true,
          brandName: true,
          application: { select: { id: true, appId: true, appSecret: true, deletedAt: true } },
          shops: {
            where: { deletedAt: null },
            select: { id: true, shopId: true, appShopId: true, name: true },
            orderBy: [{ shopId: 'asc' }, { id: 'asc' }],
          },
        },
      });
      if (!brand) {
        await this.finishBrand(executionId, brandRunId, AutoOpenStatus.failed, {
          totalShops: 0, shopsProcessed: 0, shopsOpened: 0, shopsWouldOpen: 0,
          shopsSkippedEmergency: 0, shopsFailed: 0, errorMessage: 'Brand is no longer active', shopErrors: [],
        });
        return;
      }
      const previous = await retryRead(() => this.prisma.autoOpenShopResult.findMany({
        where: { brandRunId }, select: { shopId: true, outcome: true },
      }));
      const completed = new Set(previous.map(row => row.shopId));
      const remaining = brand.shops.filter(s => !completed.has(s.shopId));
      const totalShops = previous.length + remaining.length;
      const metrics = {
        shopsPendingVerification: 0, shopsProcessed: 0, shopsOpened: 0, shopsWouldOpen: 0, shopsFailed: 0,
        shopsSkippedEmergency: 0, shopsSkippedCrClosure: 0, shopsUnverified: 0,
        shopErrors: serializedShopErrors(brandRun.shopErrors) ?? [],
      };
      const count = (outcome: string) => {
        if (outcome === 'emergency') { metrics.shopsSkippedEmergency++; return; }
        if (outcome === 'cr') { metrics.shopsSkippedCrClosure++; return; }
        if (outcome === 'configuration') { metrics.shopsFailed++; return; }
        metrics.shopsProcessed++;
        metrics.shopsWouldOpen++;
        if (outcome === 'pending') metrics.shopsPendingVerification++;
        else if (outcome === 'opened') metrics.shopsOpened++;
        else if (outcome === 'unverified') metrics.shopsUnverified++;
        else if (outcome !== 'simulation') metrics.shopsFailed++;
      };
      previous.forEach(row => count(row.outcome));
      const app = brand.application && !brand.application.deletedAt ? brand.application : null;
      const key = this.config.get<string>('APP_SECRET_ENCRYPTION_KEY') ?? '';
      const secret = app && !execution.dryRun ? openingSecret(app.appSecret, key) : null;

      await this.prisma.autoOpenBrandExecution.update({
        where: { id: brandRunId }, data: { totalShops, shopsUnverified: metrics.shopsUnverified },
      });
      type Shop = typeof brand.shops[number];
      for (let index = 0; index < remaining.length; index += BATCH_SIZE) {
        const batch = remaining.slice(index, index + BATCH_SIZE);
        const results: Prisma.AutoOpenShopResultCreateManyInput[] = [];
        const record = (shop: Shop, evidence: OpeningEvidence) => {
          const { outcome, reason, code } = evidence;
          results.push({ brandRunId, shopId: shop.shopId, appShopId: shop.appShopId,
            shopName: shop.name, recordedAt: new Date(), outcome, reason, code });
          count(outcome);
          if (['failed', 'closed', 'configuration', 'unverified'].includes(outcome)
              && metrics.shopErrors.length < MAX_RECORDED_SHOP_ERRORS) {
            metrics.shopErrors.push({ shopId: shop.shopId, appShopId: shop.appShopId,
              error: reason + (code ? ' (' + code + ')' : '') });
          }
        };
        const protection = await retryRead(() => this.selection.emergencyProtectionForBatch(
          brand.id, batch.map(shop => shop.id),
        ));
        const crProtected = await retryRead(() => this.openingGuard.crProtectedShops(batch.map(shop => shop.id)));
        const claimedShops = new Set<string>();
        const openShop = async (shop: Shop): Promise<OpeningEvidence> => {
          if (!app) return { outcome: 'configuration', reason: 'configuration' };
          if (protection.blockAll || protection.blockedShopIds.has(shop.id)) {
            return { outcome: 'emergency', reason: 'emergency' };
          }
          if (crProtected.has(shop.id)) return { outcome: 'cr', reason: 'cr' };
          if (execution.dryRun) return { outcome: 'simulation', reason: 'simulation' };
          if (!secret) return { outcome: 'failed', reason: 'auth' };
          const authKey = JSON.stringify([app.appId, shop.appShopId, shop.shopId]);
          if (this.limits.coolingDown(authKey, !!execution.scheduledSlot)) {
            return { outcome: 'failed', reason: 'auth_cooldown', code: '10101' };
          }
          let verificationToken: string | undefined;
          const opening = await this.limits.shop(app.appId, async (): Promise<OpeningEvidence> => {
            await yieldToOrders();
            let token: string;
            try {
              token = await getAuthToken(app.appId, secret, shop.appShopId, AbortSignal.timeout(30_000), { background: true });
              this.limits.recordAuth(authKey, false);
            } catch (error) {
              const evidence = openingFailure(error, 'auth');
              this.limits.recordAuth(authKey, evidence.code === '10101');
              return evidence;
            }
            let startedWrite = false;
            let uncertain = false;
            try {
              const skipped = await this.limits.write(app.appId, async (): Promise<OpeningEvidence | undefined> => {
                if (await retryRead(() => this.selection.hasLiveEmergency(brand.id, shop.id))) {
                  return { outcome: 'emergency', reason: 'emergency' };
                }
                // Commit an intent BEFORE the guard's transaction. If a worker dies
                // after DiDi receives the POST, recovery can only read the shop.
                const intent = await this.prisma.autoOpenShopResult.createMany({
                  data: [{ brandRunId, shopId: shop.shopId, appShopId: shop.appShopId,
                    shopName: shop.name, recordedAt: new Date(), outcome: 'pending', reason: 'no_ack' }],
                  skipDuplicates: true,
                });
                if (intent.count === 0) return { outcome: 'pending', reason: 'pending' };
                claimedShops.add(shop.shopId);
                await this.openingGuard.withOpeningPermit({
                  shopId: shop.id, operation: 'auto_open',
                  expected: { shopId: shop.shopId, appShopId: shop.appShopId,
                    brandId: brand.id, applicationId: app.id, appId: app.appId },
                  execute: () => {
                    startedWrite = true;
                    return requestOpening(token);
                  },
                });
              });
              if (skipped) return skipped;
            } catch (error) {
              if (error instanceof OpeningTargetChanged) return { outcome: 'failed', reason: 'identity' };
              if (isCrClosureConflict(error)) return { outcome: 'cr', reason: 'cr' };
              if (isEmergencyConflict(error)) return { outcome: 'emergency', reason: 'emergency' };
              const failure = openingFailure(error, startedWrite ? 'write' : 'guard');
              if (failure.reason !== 'no_ack') return failure;
              uncertain = true;
            }

            verificationToken = token;
            return { outcome: 'pending', reason: uncertain ? 'no_ack' : 'pending' };
          });

          // No permit is held during propagation. Reuse this shop's token only
          // for a read, even if the POST did not return a clear acknowledgement.
          const token = verificationToken;
          if (!token) return opening;
          await sleep(500);
          const detail = await this.limits.readback(app.appId, () => verifyOpening(shop, token, app.appId));
          return detail.outcome === 'opened' ? detail : opening;
        };
        const opened = await Promise.allSettled(batch.map(openShop));
        for (const [offset, result] of opened.entries()) {
          if (result.status === 'rejected') throw result.reason;
          record(batch[offset], result.value);
        }
        await this.checkpointBrand(executionId, brandRunId, brand.brandName, metrics, results, claimedShops,
          execution.totalBrands === 1 ? { totalShops, dryRun: execution.dryRun } : undefined);
        if (!execution.dryRun && app && index + BATCH_SIZE < remaining.length) await sleep(COOLDOWN_BATCH_MS);
      }

      const issues = metrics.shopsFailed + metrics.shopsUnverified;
      const status = !app ? AutoOpenStatus.failed : issues ? AutoOpenStatus.partial_success : AutoOpenStatus.done;
      await this.finishBrand(executionId, brandRunId, status, {
        totalShops, ...metrics,
        errorMessage: !app ? 'No active application linked' : issues
          ? metrics.shopsFailed + ' failed, ' + metrics.shopsUnverified + ' unverified' : null,
      });
    } catch (error) {
      const message = (error as Error).message;
      this.logger.error(`Auto Open brand run ${brandRunId} failed: ${message}`);
      await this.finishBrand(executionId, brandRunId, AutoOpenStatus.failed, { errorMessage: message });
    }
  }

  private async checkpointBrand(
    executionId: string,
    brandRunId: string,
    brandName: string,
    metrics: {
      shopsPendingVerification: number;
      shopsUnverified: number;
      shopsSkippedCrClosure: number;
      shopsProcessed: number;
      shopsOpened: number;
      shopsWouldOpen: number;
      shopsSkippedEmergency: number;
      shopsFailed: number;
      shopErrors: ShopError[];
    },
    results: Prisma.AutoOpenShopResultCreateManyInput[],
    claimedShops: Set<string>,
    single?: { totalShops: number; dryRun: boolean },
  ) {
    const fresh = results.filter(row => !claimedShops.has(row.shopId));
    const updates = results.filter(row => claimedShops.has(row.shopId)).map(row =>
      this.prisma.autoOpenShopResult.update({
        where: { brandRunId_shopId: { brandRunId, shopId: row.shopId }, outcome: 'pending' },
        data: { outcome: row.outcome, reason: row.reason, code: row.code ?? null, recordedAt: row.recordedAt },
      }));
    // A one-brand pool can publish exact counters on the same checkpoint.
    // Otherwise a large group appears to be at zero until its only brand finishes.
    const { shopsOpened, shopsWouldOpen, shopsFailed, shopsPendingVerification,
      shopsSkippedEmergency, shopsSkippedCrClosure, shopsUnverified } = metrics;
    const resolved = (single?.dryRun ? shopsWouldOpen : shopsOpened) + shopsFailed + shopsUnverified
      + shopsSkippedEmergency + shopsSkippedCrClosure + shopsPendingVerification / 2;
    const progress = single ? {
      shopsOpened, shopsWouldOpen, shopsFailed, shopsPendingVerification,
      shopsSkippedEmergency, shopsSkippedCrClosure, shopsUnverified, totalShops: single.totalShops,
      progressPercent: Math.min(99, Math.floor(100 * resolved / Math.max(1, single.totalShops))),
    } : {};
    await this.prisma.$transaction([
      ...(fresh.length ? [this.prisma.autoOpenShopResult.createMany({ data: fresh, skipDuplicates: true })] : []),
      ...updates,
      this.prisma.autoOpenBrandExecution.update({
        where: { id: brandRunId },
        data: { ...metrics, shopErrors: metrics.shopErrors as unknown as Prisma.InputJsonValue },
      }),
      this.prisma.autoOpenExecution.updateMany({
        where: { id: executionId, status: AutoOpenStatus.running },
        data: { ...progress, currentBrand: brandName, heartbeatAt: new Date() },
      }),
    ]);
  }

  private async finishBrand(
    executionId: string,
    brandRunId: string,
    status: AutoOpenStatus,
    data: Partial<{
      shopsPendingVerification: number;
      shopsUnverified: number;
      shopsSkippedCrClosure: number;
      totalShops: number;
      shopsProcessed: number;
      shopsOpened: number;
      shopsWouldOpen: number;
      shopsSkippedEmergency: number;
      shopsFailed: number;
      errorMessage: string | null;
      shopErrors: ShopError[];
    }>,
  ) {
    await this.prisma.autoOpenBrandExecution.update({
      where: { id: brandRunId },
      data: {
        ...data,
        shopErrors: undefined,
        status,
        finishedAt: new Date(),
        ...(data.shopErrors ? { shopErrors: data.shopErrors as unknown as Prisma.InputJsonValue } : {}),
      },
    });
    // A transient failure while aggregating must not rewrite a completed
    // brand as failed. Recovery will reconcile the existing checkpoints.
    await this.reconcileExecution(executionId).catch(() => {
      this.logger.warn('Auto Open summary deferred to recovery for ' + executionId);
    });
  }

  private assertRemoteWriteGates(dryRun: boolean, executionWritesEnabled: boolean) {
    const serverWritesEnabled = this.config.get<string>('AUTO_OPEN_REMOTE_WRITE_ENABLED')?.trim().toLowerCase() === 'true';
    if (!dryRun && (!executionWritesEnabled || !serverWritesEnabled)) {
      throw new Error('Live Auto Open was stopped because remote writes are disabled on this server');
    }
  }
}
