import { ContainFailure } from '../queue/contain-failure';
import { OnWorkerEvent, Processor, WorkerHost } from '@nestjs/bullmq';
import { Injectable, Logger } from '@nestjs/common';
import { Job } from 'bullmq';
import { KaType, Prisma } from '@prisma/client';
import { CatalogSyncService, StoreFetchSession } from '../catalog/catalog-sync.service';
import { JobPrismaService } from '../prisma/prisma.service';

interface FetchLog {
  brandId: string;
  brandName: string;
  success: boolean;
  shops: number;
  items: number;
  error?: string;
  applicationShops?: number;
  detailFailures?: number;
  missingLocal?: number;
  unverified?: number;
  otherBrands?: number;
  recovered?: number;
  rateLimited?: number;
  authorizationFailures?: number;
  created?: number;
  updated?: number;
  unchanged?: number;
}

// Pool history is visible to operators. Never echo an upstream response, URL,
// Prisma invocation, identifiers from a conflict or an authentication secret.
function fetchMessage(error: unknown) {
  const text = error instanceof Error ? error.message : '';
  if (/active emergency/i.test(text)) return 'Store fetch deferred during an active emergency';
  if (/10005|HTTP 429|rate limited/i.test(text)) return 'DiDi rate limit (10005/429)';
  if (/10101|authorization/i.test(text)) return 'DiDi store authorization missing (10101)';
  if (/timed out|timeout|P2024/i.test(text)) return 'Fetch timed out';
  if (/conflicting store identifiers|synchronize shop mappings|unique constraint/i.test(text)) return 'Conflicting store identifiers';
  if (/linked application|link changed/i.test(text)) return 'Invalid or changed linked application';
  if (/\/v1\/shop\/shop\/list/.test(text)) return 'Incomplete or invalid store directory';
  return 'Catalog fetch failed';
}

class CountryFetchStoppedError extends Error {}
class BrandFetchStoppedError extends Error {}

@Injectable()
@Processor('auto-fetch', { concurrency: 3 })
export class AutoFetchProcessor extends WorkerHost {
  private readonly logger = new Logger(AutoFetchProcessor.name);

  constructor(
    private readonly prisma: JobPrismaService,
    private readonly catalog: CatalogSyncService,
  ) { super(); }

  async process(job: Job<{ executionId: string }>) {
    const executionId = job.data.executionId;
    const claimed = await this.prisma.autoFetchExecution.updateMany({
      where: { id: executionId, status: 'pending', cancelRequested: false },
      data: { status: 'running', startedAt: new Date(), progressPercent: 0, errorMessage: null },
    });
    if (claimed.count === 0) {
      await this.finishRecoveredJob(executionId);
      return;
    }
    const execution = await this.prisma.autoFetchExecution.findUnique({
      where: { id: executionId },
      include: { pool: { include: { brandSettings: true } } },
    });
    if (!execution) return;

    const settings = new Map(execution.pool.brandSettings.map(setting => [setting.brandId, setting]));
    const manualCkaIds = execution.pool.brandSettings
      .filter(setting => setting.manuallyIncluded && setting.active)
      .map(setting => setting.brandId);
    const brands = (await this.prisma.brand.findMany({
      where: execution.requestedBrandIds.length > 0
        ? {
            id: { in: execution.requestedBrandIds },
            country: execution.pool.country,
            deletedAt: null,
            applicationId: { not: null },
          }
        : {
            country: execution.pool.country,
            deletedAt: null,
            applicationId: { not: null },
            OR: [
              { kaType: KaType.KA },
              { id: { in: manualCkaIds }, kaType: KaType.CKA },
            ],
          },
      select: {
        id: true,
        brandName: true,
        kaType: true,
        _count: { select: { shops: { where: { deletedAt: null } } } },
      },
      orderBy: [{ applicationId: 'asc' }, { brandName: 'asc' }],
    })).filter(brand => execution.requestedBrandIds.length > 0 || settings.get(brand.id)?.active !== false);

    const targetCount = execution.requestedBrandIds.length || brands.length;
    await this.prisma.autoFetchExecution.update({
      where: { id: executionId },
      data: { totalBrands: targetCount },
    });

    const logs: FetchLog[] = [];
    const session: StoreFetchSession = {};
    const stores = execution.pool.kind === 'stores';
    let successful = 0;
    let complete = 0;
    let cancelled = 0;
    let countryCancelled = false;
    let totalShops = 0;
    let totalItems = 0;
    for (let index = 0; index < brands.length; index++) {
      const brand = brands[index];
      try {
        await this.ensureActive(executionId, brand.id);
      } catch (error) {
        if (error instanceof CountryFetchStoppedError) {
          countryCancelled = true;
          break;
        }
        if (!(error instanceof BrandFetchStoppedError)) throw error;
        cancelled++;
        logs.push({ brandId: brand.id, brandName: brand.brandName, success: false, shops: 0, items: 0, error: 'Stopped manually' });
        continue;
      }

      await this.prisma.autoFetchExecution.updateMany({
        where: { id: executionId, status: 'running' },
        data: {
          currentBrand: brand.brandName, progressPercent: Math.floor((index / Math.max(brands.length, 1)) * 100),
          ...(index > 0 ? {
            brandsSucceeded: stores ? complete : successful, totalShops, totalItems,
            logs: { brands: logs.slice() } as unknown as Prisma.InputJsonValue,
          } : {}),
        },
      });
      const ensureActive = () => this.ensureActive(executionId, brand.id);
      try {
        if (stores) {
          const result = await this.catalog.syncBrandStores(brand.id, ensureActive, session);
          await ensureActive();
          totalShops += result.totalShops;
          const { detailFailures, missingLocal, applicationShops, unverified, otherBrands,
            recovered, rateLimited, authorizationFailures } = result;
          const verified = !detailFailures && !missingLocal;
          const success = verified || result.totalShops > 0;
          logs.push({
            brandId: brand.id,
            brandName: brand.brandName,
            success,
            shops: result.totalShops,
            items: 0,
            detailFailures, missingLocal, applicationShops, unverified, otherBrands,
            recovered, rateLimited, authorizationFailures,
            created: result.created, updated: result.updated, unchanged: result.unchanged,
            error: [
              detailFailures ? `${detailFailures} unconfirmed across the application` : '',
              authorizationFailures ? `${authorizationFailures} without authorization (10101)` : '',
              missingLocal ? `${missingLocal} local stores not confirmed for this brand` : '',
            ].filter(Boolean).join(' · ') || undefined,
          });
          if (success) successful++;
          if (verified) complete++;
        } else {
          let storeDetailFailures = 0;
          if (brand._count.shops === 0) {
            const storeResult = await this.catalog.syncBrandStores(brand.id, ensureActive, session);
            storeDetailFailures = storeResult.detailFailures;
          }
          const result = await this.catalog.syncBrandMenus(brand.id, undefined, ensureActive, storeDetailFailures > 0);
          await ensureActive();
          totalShops += result.totalShops;
          totalItems += result.totalItems;
          const success = result.shopsSucceeded > 0 || (result.totalShops === 0 && !storeDetailFailures);
          logs.push({
            brandId: brand.id,
            brandName: brand.brandName,
            success,
            shops: result.shopsSucceeded,
            items: result.totalItems,
            error: [
              storeDetailFailures > 0 ? `${storeDetailFailures} shop detail(s) failed` : '',
              result.shopsFailed > 0 ? `${result.shopsFailed} menu(s) failed` : '',
            ].filter(Boolean).join('; ') || undefined,
          });
          if (!success) throw new Error(result.failures[0]?.error ?? 'All menu downloads failed');
          successful++;
          if (result.shopsFailed === 0 && storeDetailFailures === 0) complete++;
        }
      } catch (error) {
        if (error instanceof CountryFetchStoppedError) {
          countryCancelled = true;
          break;
        }
        if (error instanceof BrandFetchStoppedError) {
          cancelled++;
          logs.push({ brandId: brand.id, brandName: brand.brandName, success: false, shops: 0, items: 0, error: 'Stopped manually' });
          continue;
        }
        const existing = logs.find(log => log.brandId === brand.id);
        const message = fetchMessage(error);
        if (existing) existing.error = message;
        else logs.push({ brandId: brand.id, brandName: brand.brandName, success: false, shops: 0, items: 0, error: message });
        this.logger.error(`${execution.pool.kind} fetch failed for ${brand.brandName}: ${message}`);
      }
    }

    const allCancelled = brands.length > 0 && cancelled === brands.length;
    const status = countryCancelled || allCancelled
      ? 'cancelled'
      : targetCount > 0 && complete === targetCount
        ? 'done'
        : successful > 0 ? 'partial_success' : 'failed';
    const firstError = !brands.length || brands.length < targetCount
      ? 'No eligible linked application for one or more requested brands'
      : logs.find(log => log.error)?.error;
    await this.prisma.autoFetchExecution.updateMany({
      where: { id: executionId, status: 'running' },
      data: {
        status,
        finishedAt: new Date(),
        brandsSucceeded: stores ? complete : successful,
        totalShops,
        totalItems,
        progressPercent: 100,
        currentBrand: null,
        errorMessage: status === 'done'
          ? null
          : status === 'cancelled' ? 'Stopped manually' : firstError ?? 'One or more brands failed',
        logs: { brands: logs } as unknown as Prisma.InputJsonValue,
      },
    });
  }

  private async ensureActive(executionId: string, brandId: string) {
    const execution = await this.prisma.autoFetchExecution.findUnique({
      where: { id: executionId },
      select: { status: true, cancelRequested: true, cancelledBrandIds: true },
    });
    if (execution?.status !== 'running' || execution.cancelRequested) throw new CountryFetchStoppedError();
    if (execution.cancelledBrandIds.includes(brandId)) throw new BrandFetchStoppedError();
  }

  private async finishRecoveredJob(executionId: string) {
    const execution = await this.prisma.autoFetchExecution.findUnique({
      where: { id: executionId },
      select: { status: true, cancelRequested: true },
    });
    if (execution?.status !== 'running') return;
    await this.prisma.autoFetchExecution.updateMany({
      where: { id: executionId, status: 'running' },
      data: {
        status: execution.cancelRequested ? 'cancelled' : 'failed',
        finishedAt: new Date(),
        progressPercent: 100,
        currentBrand: null,
        errorMessage: execution.cancelRequested
          ? 'Stopped manually after the queue recovered an interrupted job'
          : 'Queue recovered an interrupted job; run the fetch again',
      },
    });
  }

  @OnWorkerEvent('failed')
  @ContainFailure()
  async failed(job: Job<{ executionId: string }> | undefined, error: Error) {
    if (!job?.data.executionId) return;
    await this.prisma.autoFetchExecution.updateMany({
      where: { id: job.data.executionId, status: { in: ['pending', 'running'] } },
      data: { status: 'failed', finishedAt: new Date(), progressPercent: 100, errorMessage: fetchMessage(error) },
    });
  }
}
