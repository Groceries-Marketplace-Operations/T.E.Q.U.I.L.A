import { BadRequestException, Injectable, Logger, NotFoundException, OnModuleInit, Optional } from '@nestjs/common';
import { StoreFreshnessService } from '../catalog/store-freshness.service';
import { InjectQueue } from '@nestjs/bullmq';
import { AutoFetchKind, AutoFetchPool, Country, KaType } from '@prisma/client';
import { Queue } from 'bullmq';
import { JobPrismaService } from '../prisma/prisma.service';
import { UpdateAutoFetchPoolDto } from './dto/update-auto-fetch-pool.dto';
import { nextDailyRun, nextDailyRunFromTimes, timezoneForCountry } from './auto-fetch-time.util';

const ORPHAN_GRACE_MS = 10 * 60_000;
const MISSING_CONFIRMATION_MS = 2 * 60_000;
const MISSING_BEFORE_START = 'Queue entry absent on repeated checks before the execution started';

@Injectable()
export class AutoFetchService implements OnModuleInit {
  private readonly logger = new Logger(AutoFetchService.name);
  private readonly missingSince = new Map<string, number>();

  constructor(
    private readonly prisma: JobPrismaService,
    @InjectQueue('auto-fetch') private readonly queue: Queue,
    @Optional() private readonly freshness?: StoreFreshnessService,
  ) {}

  async onModuleInit() {
    const defaults: Array<{ kind: AutoFetchKind; country: Country; hour: number; name: string }> = [];
    for (const country of [Country.MX, Country.CO, Country.CR]) {
      defaults.push(
        { kind: AutoFetchKind.stores, country, hour: 1, name: `${country} KA Stores` },
        { kind: AutoFetchKind.menu, country, hour: 3, name: `${country} KA Menus` },
      );
    }
    for (const item of defaults) {
      const timezone = timezoneForCountry(item.country);
      await this.prisma.autoFetchPool.upsert({
        where: { kind_country: { kind: item.kind, country: item.country } },
        create: {
          kind: item.kind,
          country: item.country,
          name: item.name,
          executionHour: item.hour,
          executionTimes: item.kind === AutoFetchKind.menu ? [this.formatTime(item.hour, 0)] : [],
          timezone,
          nextRunAt: nextDailyRun(new Date(), item.hour, 0, timezone),
        },
        update: {},
      });
    }
    await this.reconcileOrphanedExecutions();
  }

  async list(kind: AutoFetchKind) {
    const [pools, brands] = await Promise.all([
      this.prisma.autoFetchPool.findMany({
        where: { kind },
        include: {
          executions: { orderBy: { createdAt: 'desc' }, take: 5 },
          brandSettings: true,
        },
        orderBy: { country: 'asc' },
      }),
      this.prisma.brand.findMany({
        where: { kaType: { in: [KaType.KA, KaType.CKA] }, deletedAt: null, applicationId: { not: null } },
        select: {
          id: true,
          brandId: true,
          brandName: true,
          country: true,
          kaType: true,
          _count: { select: { shops: { where: { deletedAt: null } }, items: true } },
        },
        orderBy: { brandName: 'asc' },
      }),
    ]);

    const coverage = kind === 'stores' ? await this.freshness?.summary() : undefined;
    return pools.map(pool => {
      const settings = new Map(pool.brandSettings.map(setting => [setting.brandId, setting]));
      const countryBrands = brands.filter(brand => brand.country === pool.country)
        .map(brand => ({...brand, freshness: coverage?.get(brand.id)}));
      const kaBrands = countryBrands
        .filter(brand => brand.kaType === KaType.KA)
        .map(brand => ({
          ...brand,
          active: settings.get(brand.id)?.active ?? true,
          manuallyIncluded: false,
        }));
      const ckaBrands = countryBrands
        .filter(brand => brand.kaType === KaType.CKA && settings.get(brand.id)?.manuallyIncluded)
        .map(brand => ({
          ...brand,
          active: settings.get(brand.id)?.active ?? true,
          manuallyIncluded: true,
        }));
      const includedCkaIds = new Set(ckaBrands.map(brand => brand.id));
      const ckaCandidates = countryBrands.filter(brand => brand.kaType === KaType.CKA && !includedCkaIds.has(brand.id));
      return {
        ...pool,
        brandSettings: undefined,
        brands: [...kaBrands, ...ckaBrands],
        kaBrands,
        ckaBrands,
        ckaCandidates,
      };
    });
  }

  async update(id: string, dto: UpdateAutoFetchPoolDto) {
    const pool = await this.findOne(id);
    const hour = dto.executionHour ?? pool.executionHour;
    const minute = dto.executionMinute ?? pool.executionMinute;
    if (dto.executionTimes !== undefined && pool.kind !== AutoFetchKind.menu) {
      throw new BadRequestException('Multiple daily times are only available for Auto Menu Fetch');
    }
    const executionTimes = pool.kind === AutoFetchKind.menu
      ? this.normalizeExecutionTimes(
        dto.executionTimes
          ?? (dto.executionHour !== undefined || dto.executionMinute !== undefined
            ? [this.formatTime(hour, minute)]
            : pool.executionTimes),
      )
      : [];
    const scheduleChanged = dto.executionTimes !== undefined
      || dto.executionHour !== undefined
      || dto.executionMinute !== undefined;
    return this.prisma.autoFetchPool.update({
      where: { id },
      data: {
        active: dto.active,
        executionHour: dto.executionHour,
        executionMinute: dto.executionMinute,
        executionTimes,
        nextRunAt: scheduleChanged
          ? (pool.kind === AutoFetchKind.menu
            ? nextDailyRunFromTimes(new Date(), executionTimes, pool.timezone)
            : nextDailyRun(new Date(), hour, minute, pool.timezone))
          : undefined,
      },
    });
  }

  async addCkaBrand(poolId: string, brandId: string) {
    const { pool, brand } = await this.getPoolAndBrand(poolId, brandId);
    if (brand.kaType !== KaType.CKA) throw new BadRequestException('Only CKA brands are added manually');
    return this.prisma.autoFetchPoolBrand.upsert({
      where: { poolId_brandId: { poolId: pool.id, brandId: brand.id } },
      create: { poolId: pool.id, brandId: brand.id, active: true, manuallyIncluded: true },
      update: { active: true, manuallyIncluded: true },
    });
  }

  async removeCkaBrand(poolId: string, brandId: string) {
    await this.getPoolAndBrand(poolId, brandId);
    const setting = await this.prisma.autoFetchPoolBrand.findUnique({
      where: { poolId_brandId: { poolId, brandId } },
    });
    if (!setting?.manuallyIncluded) throw new BadRequestException('CKA brand is not included in this pool');
    await this.prisma.autoFetchPoolBrand.delete({ where: { id: setting.id } });
    return { removed: true };
  }

  async updateBrand(poolId: string, brandId: string, active: boolean) {
    const { pool, brand } = await this.getPoolAndBrand(poolId, brandId);
    const existing = await this.prisma.autoFetchPoolBrand.findUnique({
      where: { poolId_brandId: { poolId, brandId } },
    });
    if (brand.kaType === KaType.CKA && !existing?.manuallyIncluded) {
      throw new BadRequestException('Add the CKA brand to the pool before changing its status');
    }
    return this.prisma.autoFetchPoolBrand.upsert({
      where: { poolId_brandId: { poolId, brandId } },
      create: {
        poolId: pool.id,
        brandId: brand.id,
        active,
        manuallyIncluded: brand.kaType === KaType.CKA,
      },
      update: { active },
    });
  }

  async checks(poolId: string, brandId: string) {
    const {pool,brand} = await this.getPoolAndBrand(poolId, brandId);
    if (pool.kind !== 'stores' || !this.freshness) throw new NotFoundException('Store checks unavailable');
    if (brand.kaType === KaType.CKA && !(await this.prisma.autoFetchPoolBrand.findUnique({
      where: {poolId_brandId: {poolId, brandId}},
    }))?.manuallyIncluded) throw new NotFoundException('Brand not included');
    return this.freshness.details(brandId);
  }

  async runNow(id: string) {
    return this.createExecution(id, [], 'manual');
  }

  async runScheduled(poolId: string, scheduledFor: Date) {
    return this.createExecution(poolId, [], 'scheduled', scheduledFor);
  }

  async runBrand(poolId: string, brandId: string) {
    const { brand } = await this.getPoolAndBrand(poolId, brandId);
    if (brand.kaType === KaType.CKA) {
      const setting = await this.prisma.autoFetchPoolBrand.findUnique({
        where: { poolId_brandId: { poolId, brandId } },
      });
      if (!setting?.manuallyIncluded) throw new BadRequestException('Add the CKA brand to this pool first');
    }
    return this.createExecution(poolId, [brandId], 'manual_brand');
  }

  async stopPool(poolId: string) {
    await this.findOne(poolId);
    const execution = await this.prisma.autoFetchExecution.findFirst({
      where: { poolId, status: { in: ['pending', 'running'] } },
      orderBy: { createdAt: 'desc' },
    });
    if (!execution) throw new BadRequestException('There is no active country execution to stop');
    const pending = await this.prisma.autoFetchExecution.updateMany({
      where: { id: execution.id, status: 'pending' },
      data: {
        status: 'cancelled',
        cancelRequested: true,
        finishedAt: new Date(),
        currentBrand: null,
        errorMessage: 'Stopped manually at country level',
      },
    });
    if (!pending.count) {
      await this.prisma.autoFetchExecution.updateMany({
        where: { id: execution.id, status: 'running' },
        data: { cancelRequested: true, errorMessage: 'Country stop requested; finishing the current safe operation' },
      });
    }
    return this.prisma.autoFetchExecution.findUnique({ where: { id: execution.id } });
  }

  async stopBrand(poolId: string, brandId: string) {
    await this.getPoolAndBrand(poolId, brandId);
    const execution = await this.prisma.autoFetchExecution.findFirst({
      where: { poolId, status: { in: ['pending', 'running'] } },
      orderBy: { createdAt: 'desc' },
    });
    if (!execution) throw new BadRequestException('There is no active execution for this pool');
    if (!execution.cancelledBrandIds.includes(brandId)) {
      await this.prisma.autoFetchExecution.updateMany({
        where: { id: execution.id, status: { in: ['pending', 'running'] }, NOT: { cancelledBrandIds: { has: brandId } } },
        data: { cancelledBrandIds: { push: brandId } },
      });
    }
    return { executionId: execution.id, brandId, stopRequested: true };
  }

  async executions(poolId: string, page = 1, limit = 20) {
    await this.findOne(poolId);
    const safePage = Math.max(1, page);
    const safeLimit = Math.min(100, Math.max(1, limit));
    const [data, total] = await Promise.all([
      this.prisma.autoFetchExecution.findMany({
        where: { poolId },
        orderBy: { createdAt: 'desc' },
        skip: (safePage - 1) * safeLimit,
        take: safeLimit,
      }),
      this.prisma.autoFetchExecution.count({ where: { poolId } }),
    ]);
    return { data, total, page: safePage, limit: safeLimit };
  }

  async findOne(id: string) {
    const pool = await this.prisma.autoFetchPool.findUnique({ where: { id } });
    if (!pool) throw new NotFoundException('Auto fetch pool not found');
    return pool;
  }

  private async getPoolAndBrand(poolId: string, brandId: string) {
    const [pool, brand] = await Promise.all([
      this.findOne(poolId),
      this.prisma.brand.findUnique({
        where: { id: brandId },
        select: { id: true, brandName: true, country: true, kaType: true, applicationId: true, deletedAt: true },
      }),
    ]);
    if (!brand || brand.deletedAt) throw new NotFoundException('Brand not found');
    if (brand.country !== pool.country) throw new BadRequestException('Brand and pool must belong to the same country');
    if (!brand.applicationId) throw new BadRequestException('Brand has no linked application credentials');
    if (brand.kaType !== KaType.KA && brand.kaType !== KaType.CKA) {
      throw new BadRequestException('Only KA and manually included CKA brands can use Auto Fetch');
    }
    return { pool, brand };
  }

  private scheduleAfter(pool: AutoFetchPool, lastRunAt: Date) {
    const nextRunAt = pool.kind === 'menu' && pool.executionTimes.length
      ? nextDailyRunFromTimes(lastRunAt, pool.executionTimes, pool.timezone)
      : nextDailyRun(lastRunAt, pool.executionHour, pool.executionMinute, pool.timezone);
    return { lastRunAt, nextRunAt };
  }

  private async createExecution(poolId: string, requestedBrandIds: string[], trigger: string, scheduledFor?: Date) {
    // Manual requests and cron replicas share this short reservation. Never hold a SQL lock during Redis I/O.
    const reservation = await this.prisma.$transaction(async tx => {
      await tx.$queryRaw`SELECT id FROM auto_fetch_pool WHERE id = ${poolId}::uuid FOR UPDATE`;
      const pool = await tx.autoFetchPool.findUnique({ where: { id: poolId } });
      if (!pool) throw new NotFoundException('Auto fetch pool not found');
      if (scheduledFor && (!pool.active || pool.nextRunAt.getTime() !== scheduledFor.getTime()
        || scheduledFor.getTime() > Date.now())) return null;

      const active = await tx.autoFetchExecution.findFirst({
        where: { poolId, status: { in: ['pending', 'running'] } },
        select: { id: true },
      });
      if (active) {
        if (scheduledFor) return null;
        throw new BadRequestException('This pool already has an execution pending or running');
      }
      if (scheduledFor) {
        // A worker can finish even if the producer lost its Redis reply or the schedule update failed.
        const previous = await tx.autoFetchExecution.findFirst({
          where: { poolId, trigger: 'scheduled', createdAt: { gte: scheduledFor } },
          orderBy: { createdAt: 'desc' },
          select: { createdAt: true, startedAt: true, status: true, errorMessage: true },
        });
        if (previous && (previous.startedAt || previous.status !== 'failed' || previous.errorMessage !== MISSING_BEFORE_START)) {
          await tx.autoFetchPool.update({
            where: { id: poolId }, data: this.scheduleAfter(pool, previous.createdAt),
          });
          return null;
        }
      }
      const execution = await tx.autoFetchExecution.create({ data: { poolId, trigger, requestedBrandIds } });
      return { pool, execution };
    });
    if (!reservation) return null;
    const { pool, execution } = reservation;
    // A lost reply is ambiguous. Preserve pending until the worker starts or reconciliation verifies absence.
    await this.queue.add(`fetch-${pool.kind}`, { executionId: execution.id }, {
      jobId: execution.id,
      attempts: 1,
      removeOnComplete: 100,
      removeOnFail: 100,
    });
    if (scheduledFor) {
      await this.prisma.autoFetchPool.updateMany({
        where: { id: poolId, active: true, nextRunAt: scheduledFor },
        data: this.scheduleAfter(pool, new Date()),
      });
    }
    return execution;
  }

  private async orphanEvidence(id: string) {
    try {
      const job = await this.queue.getJob(id);
      if (!job) {
        const now = Date.now();
        const firstMiss = this.missingSince.get(id);
        if (firstMiss === undefined) this.missingSince.set(id, now);
        return firstMiss !== undefined && now - firstMiss >= MISSING_CONFIRMATION_MS ? 'missing' : null;
      }
      this.missingSince.delete(id);
      const state = await job.getState();
      return state === 'completed' || state === 'failed' ? state : null;
    } catch {
      this.missingSince.delete(id);
      this.logger.warn('Could not verify Auto Fetch queue state; execution retained');
      return null;
    }
  }

  async reconcileOrphanedExecutions() {
    const cutoff = new Date(Date.now() - ORPHAN_GRACE_MS);
    const candidates = await this.prisma.autoFetchExecution.findMany({
      where: {
        status: { in: ['pending', 'running'] }, finishedAt: null, createdAt: { lte: cutoff },
        OR: [{ startedAt: null }, { startedAt: { lte: cutoff } }],
      },
      select: { id: true, status: true, startedAt: true, cancelRequested: true },
    });
    const ids = new Set(candidates.map(row => row.id));
    for (const id of this.missingSince.keys()) if (!ids.has(id)) this.missingSince.delete(id);
    for (const execution of candidates) {
      const evidence = await this.orphanEvidence(execution.id);
      if (!evidence) continue;
      const neverStarted = execution.status === 'pending' && !execution.startedAt && evidence === 'missing';
      const result = await this.prisma.autoFetchExecution.updateMany({
        where: { ...execution, finishedAt: null },
        data: {
          status: execution.cancelRequested ? 'cancelled' : 'failed',
          finishedAt: new Date(),
          progressPercent: 100,
          currentBrand: null,
          errorMessage: execution.cancelRequested
            ? 'Stopped manually; queue worker no longer active'
            : neverStarted ? MISSING_BEFORE_START : `Queue job ${evidence} without a final execution result`,
        },
      });
      this.missingSince.delete(execution.id);
      if (result.count) this.logger.warn(`Reconciled orphaned auto fetch execution ${execution.id} (${evidence})`);
    }
  }

  private normalizeExecutionTimes(values: string[]) {
    const normalized = [...new Set(values.map(value => value.trim()))].sort();
    if (normalized.length === 0) throw new BadRequestException('At least one daily execution time is required');
    if (normalized.length > 24) throw new BadRequestException('A maximum of 24 daily execution times is allowed');
    if (normalized.some(value => !/^([01]\d|2[0-3]):[0-5]\d$/.test(value))) {
      throw new BadRequestException('Execution times must use HH:mm format');
    }
    return normalized;
  }

  private formatTime(hour: number, minute: number) {
    return `${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}`;
  }
}
