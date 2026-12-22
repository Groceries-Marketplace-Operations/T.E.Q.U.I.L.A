import { Processor, WorkerHost } from '@nestjs/bullmq';
import { ConfigService } from '@nestjs/config';
import { AutoOpenStatus, Prisma } from '@prisma/client';
import { Job } from 'bullmq';
import { PrismaService } from '../prisma/prisma.service';
import { BATCH_SIZE, COOLDOWN_BATCH_MS, getAuthToken, sleep } from '../queue/handlers/didi-food.util';
import { AutoOpenProcessor, MAX_RECORDED_SHOP_ERRORS, serializedShopErrors } from './auto-open.processor';
import { OpeningEvidence, OpeningShop, openingSecret, verifyOpening } from './auto-open-verification';

const READ_CONCURRENCY = 3;

// A single job owns a pool execution. Only persisted pending rows can be read again on retry.
@Processor('auto-open-verification', { concurrency: 2 })
export class AutoOpenVerificationProcessor extends WorkerHost {
  constructor(
    private readonly prisma: PrismaService,
    private readonly config: ConfigService,
    private readonly openings: AutoOpenProcessor,
  ) {
    super();
  }

  async process(job: Job<{ executionId: string }>): Promise<void> {
    const { executionId } = job.data;
    const execution = await this.prisma.autoOpenExecution.findUnique({
      where: { id: executionId },
      include: { brandRuns: { orderBy: [{ createdAt: 'asc' }, { id: 'asc' }] } },
    });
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
      const brand = await this.prisma.brand.findFirst({
        where: { id: run.brandId, deletedAt: null },
        select: { application: { select: { appId: true, appSecret: true, deletedAt: true } } },
      });
      const app = brand?.application;
      const key = this.config.get<string>('APP_SECRET_ENCRYPTION_KEY');
      const secret = app && !app.deletedAt ? openingSecret(app.appSecret, key) : null;
      const check = async (shop: OpeningShop): Promise<OpeningEvidence> => {
        try {
          if (app && secret) {
            return await this.openings.limits.shop(app.appId, async () => {
              const token = await getAuthToken(app.appId, secret, shop.appShopId, AbortSignal.timeout(30_000));
              this.openings.limits.recordAuth(JSON.stringify([app.appId, shop.appShopId, shop.shopId]), false);
              return verifyOpening(shop, token);
            });
          }
        } catch {
          // Auth errors can include provider URLs. Keep only the safe reason below.
        }
        return { outcome: 'unverified', reason: 'verify_auth' };
      };
      const errors = serializedShopErrors(run.shopErrors) ?? [];
      const counts = {
        shopsPendingVerification: run.shopsPendingVerification, shopsOpened: run.shopsOpened,
        shopsFailed: run.shopsFailed, shopsUnverified: run.shopsUnverified ?? 0,
      };
      while (counts.shopsPendingVerification > 0) {
        const batch = await this.prisma.autoOpenShopResult.findMany({
          where: { brandRunId: run.id, outcome: 'pending' },
          select: { shopId: true, appShopId: true }, orderBy: { shopId: 'asc' }, take: BATCH_SIZE,
        });
        if (!batch.length) {
          // Recover stale counters in-place and continue with other brands.
          // A single empty checkpoint must not block the entire pool.
          break;
        }
        const writes: Prisma.PrismaPromise<unknown>[] = [];
        for (let i = 0; i < batch.length; i += READ_CONCURRENCY) {
          const results = await Promise.all(batch.slice(i, i + READ_CONCURRENCY).map(async shop => ({
            shop, evidence: await check(shop), recordedAt: new Date(),
          })));
          for (const { shop, evidence, recordedAt } of results) {
            const { shopId, appShopId } = shop;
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
            writes.push(this.prisma.autoOpenShopResult.update({
              where: { brandRunId_shopId: { brandRunId: run.id, shopId }, outcome: 'pending' },
              data: { outcome, reason, code: code ?? null, recordedAt },
            }));
          }
        }

        // The pending predicate rolls the entire checkpoint back on a duplicate delivery.
        const issues = counts.shopsFailed + counts.shopsUnverified;
        await this.prisma.$transaction([
          ...writes,
          this.prisma.autoOpenBrandExecution.update({
            where: { id: run.id },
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
            where: { id: executionId, status: AutoOpenStatus.running },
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
