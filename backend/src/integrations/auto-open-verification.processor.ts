import { Processor, WorkerHost } from '@nestjs/bullmq';
import { ConfigService } from '@nestjs/config';
import { AutoOpenStatus, Prisma } from '@prisma/client';
import { Job } from 'bullmq';
import { PrismaService } from '../prisma/prisma.service';
import { retryRead, yieldToOrders } from '../prisma/pool-control';
import { BATCH_SIZE, COOLDOWN_BATCH_MS, getAuthToken, sleep } from '../queue/handlers/didi-food.util';
import { AutoOpenProcessor, MAX_RECORDED_SHOP_ERRORS, serializedShopErrors } from './auto-open.processor';
import { OpeningEvidence, OpeningShop, openingFailure, openingSecret, verifyOpening } from './auto-open-verification';

// A single large execution cannot consume every secondary GET permit.
// AutoOpenLimits shares the smaller global budget across both jobs.
const READ_CONCURRENCY = 2;

// A single job owns a pool execution. Only persisted pending rows can be read again on retry.
@Processor('auto-open-verification', { concurrency: 2 })
export class AutoOpenVerificationProcessor extends WorkerHost {
  private readonly active = new Map<string, Promise<void>>();

  constructor(
    private readonly prisma: PrismaService,
    private readonly config: ConfigService,
    private readonly openings: AutoOpenProcessor,
  ) {
    super();
  }

  async process(job: Job<{ executionId: string }>): Promise<void> {
    const { executionId } = job.data;
    // While recovery uses the same BullMQ job ID, a redelivery after a lost
    // lock can still overlap a live worker. Wait for that same checkpoint.
    const running = this.active.get(executionId);
    if (running) return running;
    const pending = this.verifyExecution(executionId);
    this.active.set(executionId, pending);
    try { await pending; }
    finally { this.active.delete(executionId); }
  }

  private async verifyExecution(executionId: string): Promise<void> {
    await yieldToOrders();
    const execution = await retryRead(() => this.prisma.autoOpenExecution.findUnique({
      where: { id: executionId },
      include: { brandRuns: { orderBy: [{ createdAt: 'asc' }, { id: 'asc' }] } },
    }));
    if (!execution || execution.dryRun || execution.status !== AutoOpenStatus.running
        || !execution.verificationStartedAt || execution.brandRuns.length !== execution.totalBrands
        || execution.brandRuns.some(r => r.status === 'pending' || r.status === 'running')) return;

    const totals = {
      shopsPendingVerification: execution.shopsPendingVerification,
      shopsOpened: execution.shopsOpened, shopsFailed: execution.shopsFailed,
      shopsUnverified: execution.shopsUnverified ?? 0,
    };
    const initialPending = Math.max(1, totals.shopsPendingVerification);
    for (const run of execution.brandRuns) {
      if (!run.shopsPendingVerification) continue;
      const brand = await retryRead(() => this.prisma.brand.findFirst({
        where: { id: run.brandId, deletedAt: null },
        select: { application: { select: { appId: true, appSecret: true, deletedAt: true } } },
      }));
      const app = brand?.application;
      const key = this.config.get<string>('APP_SECRET_ENCRYPTION_KEY');
      const secret = app && !app.deletedAt ? openingSecret(app.appSecret, key) : null;
      const check = async (shop: OpeningShop): Promise<OpeningEvidence> => {
        if (!app || !secret) return { outcome: 'unverified', reason: 'verify_auth' };
        return this.openings.limits.verify(app.appId, async (): Promise<OpeningEvidence> => {
          let token: string;
          try {
            token = await getAuthToken(app.appId, secret, shop.appShopId, AbortSignal.timeout(30_000), { background: true });
            this.openings.limits.recordAuth(JSON.stringify([app.appId, shop.appShopId, shop.shopId]), false);
          } catch (error) {
            // Provider errors can contain credentials. Retain only the numeric code.
            return { outcome: 'unverified', reason: 'verify_auth', code: openingFailure(error, 'auth').code };
          }
          return verifyOpening(shop, token, app.appId);
        });
      };
      const errors = serializedShopErrors(run.shopErrors) ?? [];
      const counts = {
        shopsPendingVerification: run.shopsPendingVerification, shopsOpened: run.shopsOpened,
        shopsFailed: run.shopsFailed, shopsUnverified: run.shopsUnverified ?? 0,
      };
      while (counts.shopsPendingVerification > 0) {
        await yieldToOrders();
        const batch = await retryRead(() => this.prisma.autoOpenShopResult.findMany({
          where: { brandRunId: run.id, outcome: 'pending' },
          select: { shopId: true, appShopId: true }, orderBy: { shopId: 'asc' }, take: BATCH_SIZE,
        }));
        if (!batch.length) {
          // Recover stale counters in-place and continue with other brands.
          // A single empty checkpoint must not block the entire pool.
          break;
        }
        // A slow shop only holds its own reader. Keep results in shop order so
        // concurrent workers always lock checkpoints in the same order.
        const results: { evidence: OpeningEvidence; recordedAt: Date }[] = [];
        let cursor = 0;
        const read = async () => {
          while (cursor < batch.length) {
            const index = cursor++;
            results[index] = { evidence: await check(batch[index]), recordedAt: new Date() };
          }
        };
        const readers = await Promise.allSettled(Array.from({ length: Math.min(READ_CONCURRENCY, batch.length) }, read));
        for (const result of readers) if (result.status === 'rejected') throw result.reason;
        await yieldToOrders();
        const writes = results.map(({ evidence, recordedAt }, index) => {
          const { shopId, appShopId } = batch[index];
          const { outcome, reason, code } = evidence;
          const metric = outcome === 'opened' ? 'shopsOpened'
            : outcome === 'closed' ? 'shopsFailed' : 'shopsUnverified';
          counts[metric]++;
          totals[metric]++;
          counts.shopsPendingVerification--;
          totals.shopsPendingVerification--;
          if (outcome !== 'opened' && errors.length < MAX_RECORDED_SHOP_ERRORS) {
            errors.push({ shopId, appShopId, error: reason + (code ? ' (' + code + ')' : '') });
          }
          return this.prisma.autoOpenShopResult.update({
            where: { brandRunId_shopId: { brandRunId: run.id, shopId }, outcome: 'pending' },
            data: { outcome, reason, code: code ?? null, recordedAt },
          });
        });

        // The pending predicate rolls the entire checkpoint back on a duplicate delivery.
        const issues = counts.shopsFailed + counts.shopsUnverified;
        await this.prisma.$transaction([
          ...writes,
          this.prisma.autoOpenBrandExecution.update({
            where: { id: run.id, shopsPendingVerification: counts.shopsPendingVerification + batch.length },
            data: {
              ...counts, shopErrors: errors as unknown as Prisma.InputJsonValue,
              ...(!counts.shopsPendingVerification && { finishedAt: new Date() }),
              ...(issues && run.status === AutoOpenStatus.done ? {
                status: AutoOpenStatus.partial_success,
              } : {}),
              ...(issues && (run.status === 'done' || run.status === 'partial_success') ? {
                errorMessage: counts.shopsFailed + ' failed, ' + counts.shopsUnverified + ' unverified',
              } : {}),
            },
          }),
          this.prisma.autoOpenExecution.update({
            where: { id: executionId, status: AutoOpenStatus.running,
              shopsPendingVerification: totals.shopsPendingVerification + batch.length },
            data: {
              ...totals, currentBrand: run.brandName, heartbeatAt: new Date(),
              progressPercent: Math.min(99, Math.floor(100 - (100 - execution.progressPercent) * totals.shopsPendingVerification / initialPending)),
            },
          }),
        ]);
        if (counts.shopsPendingVerification) await sleep(COOLDOWN_BATCH_MS);
      }
    }
    await this.openings.reconcileExecution(executionId);
  }
}
