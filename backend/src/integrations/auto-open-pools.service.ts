import { autoOpenQueue, inManagedScope, OXXO_MX_POOL, OXXO_MX_BRAND_ID, OXXO_QUEUE } from './auto-open-scope';
import { ListAutoOpenResultsDto } from './dto/list-auto-open-results.dto';
import { exportOpenResults, openResultFilter } from './auto-open-report';
import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { InjectQueue } from '@nestjs/bullmq';
import { Queue } from 'bullmq';
import { Country, KaType, Prisma } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { WebhookSenderService } from '../webhooks/webhook-sender.service';
import { CreatePoolDto } from './dto/create-pool.dto';
import { UpdatePoolDto } from './dto/update-pool.dto';
import { SendNotificationDto } from './dto/send-notification.dto';
import { ListAutoOpenStoresDto } from './dto/list-auto-open-stores.dto';
import {
  AutoOpenSelectionService,
  autoOpenPoolBrandSummaryKey,
  emptyAutoOpenStoreSummary,
} from './auto-open-selection.service';

const POOL_INCLUDE = {
  webhook: { select: { id: true, name: true } },
  brands: {
    where: { brand: { deletedAt: null } },
    include: {
      brand: { select: { id: true, brandName: true, brandId: true, country: true } },
    },
  },
} satisfies Prisma.AutoOpenPoolInclude;

const MANAGED_KA_POOLS = [
  { key: 'ka-MX', name: 'KA Auto Open — Mexico', country: Country.MX },
  { key: 'ka-CO', name: 'KA Auto Open — Colombia', country: Country.CO },
  { key: 'ka-CR', name: 'KA Auto Open — Costa Rica', country: Country.CR },
] as const;

export const AUTO_OPEN_NOTIFICATION_WEBHOOK_ID = 'a0700000-0000-4000-8000-000000000001';

@Injectable()
export class AutoOpenPoolsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly webhookSender: WebhookSenderService,
    private readonly config: ConfigService,
    @InjectQueue('auto-open') private readonly queue: Queue,
    private readonly selection: AutoOpenSelectionService,
    @InjectQueue(OXXO_QUEUE) private readonly oxxoQueue?: Queue,
  ) {}

  remoteWritesEnabled() {
    return this.config.get<string>('AUTO_OPEN_REMOTE_WRITE_ENABLED')?.trim().toLowerCase() === 'true';
  }

  capabilities() {
    const remoteWritesEnabled = this.remoteWritesEnabled();
    return {
      dryRunAvailable: true,
      remoteWritesEnabled,
      liveModeAvailable: remoteWritesEnabled,
      reason: remoteWritesEnabled
        ? 'The server remote-write gate is enabled. Each pool must still be explicitly switched out of dry-run.'
        : 'Live Auto Open is disabled on this server. AUTO_OPEN_REMOTE_WRITE_ENABLED must be enabled after reviewing a dry-run.',
    };
  }

  async ensureManagedKaPools(onlyCountry?: Country) {
    for (const definition of MANAGED_KA_POOLS) {
      if (onlyCountry && definition.country !== onlyCountry) continue;
      await this.prisma.$transaction(async tx => {
        const pool = await tx.autoOpenPool.upsert({
          where: { managedKey: definition.key },
          create: {
            managedKey: definition.key,
            name: definition.name,
            country: definition.country,
            active: false,
            dryRun: true,
            executionHours: [3, 9, 15, 21],
            timezone: 'America/Mexico_City',
            webhook: { connect: { id: AUTO_OPEN_NOTIFICATION_WEBHOOK_ID } },
          },
          // Preserve a chosen MX notification destination on refresh and split.
          update: definition.country === Country.MX ? {} : {
            webhook: { connect: { id: AUTO_OPEN_NOTIFICATION_WEBHOOK_ID } },
          },
          select: { id: true },
        });
        // Always lock the original pool first. A cutover cannot race another
        // reconciliation, a manual run, or an operator editing either group.
        await this.lockPoolForUpdate(tx, pool.id);
        const parent = await this.readMembership(tx, pool.id);
        const brands = await tx.brand.findMany({
          where: { country: definition.country, kaType: KaType.KA, deletedAt: null },
          select: { id: true, brandId: true },
        });
        if (definition.key === 'ka-MX') {
          const oxxo = brands.find(brand => brand.brandId === OXXO_MX_BRAND_ID);
          let separate = await tx.autoOpenPool.findUnique({
            where: { managedKey: OXXO_MX_POOL }, select: { id: true },
          });
          if (oxxo && (!separate || parent.brands.some(item => item.brandId === oxxo.id))) {
            if (await this.hasOpenExecution(tx, pool.id)) return;
            const wasExcluded = parent.brandExclusions.some(item => item.brandId === oxxo.id);
            if (!separate) {
              separate = await tx.autoOpenPool.create({
                data: {
                  managedKey: OXXO_MX_POOL, name: 'KA Auto Open — OXXO México', country: Country.MX,
                  active: parent.active && !wasExcluded, dryRun: parent.dryRun,
                  executionHours: parent.executionHours, timezone: parent.timezone,
                  webhookId: parent.webhookId,
                },
                select: { id: true },
              });
              if (wasExcluded) {
                await tx.autoOpenPoolBrandExclusion.createMany({
                  data: [{ poolId: separate.id, brandId: oxxo.id }], skipDuplicates: true,
                });
              }
              if (parent.name === 'KA Auto Open — Mexico') {
                await tx.autoOpenPool.update({
                  where: { id: parent.id }, data: { name: 'KA Auto Open — México (sin OXXO)' },
                });
              }
            }
            // A rollback to a version that treats MX as one list must not
            // silently pull this brand back into both schedules.
            await tx.autoOpenPoolBrandExclusion.createMany({
              data: [{ poolId: pool.id, brandId: oxxo.id }], skipDuplicates: true,
            });
          }
          if (separate) {
            await this.lockPoolForUpdate(tx, separate.id);
            const child = await this.readMembership(tx, separate.id);
            await this.syncMembership(tx, child, oxxo ? [oxxo.id] : []);
          }
        }
        await this.syncMembership(tx, parent, brands
          .filter(brand => inManagedScope(definition.key, brand.brandId))
          .map(brand => brand.id));
      }, { timeout: 10_000 });
    }
  }

  private async readMembership(tx: Prisma.TransactionClient, id: string) {
    const pool = await tx.autoOpenPool.findUnique({
      where: { id },
      select: {
        id: true, name: true, active: true, dryRun: true, timezone: true, executionHours: true, webhookId: true,
        brands: { select: { brandId: true } }, brandExclusions: { select: { brandId: true } },
      },
    });
    if (!pool) throw new NotFoundException('Auto Open pool not found');
    return pool;
  }

  private hasOpenExecution(tx: Prisma.TransactionClient, poolId: string) {
    return tx.autoOpenExecution.findFirst({
      where: { poolId, status: { in: ['pending', 'running'] } }, select: { id: true },
    });
  }

  private async syncMembership(
    tx: Prisma.TransactionClient,
    pool: { id: string; brands: { brandId: string }[]; brandExclusions: { brandId: string }[] },
    scope: string[],
  ) {
    const excluded = new Set(pool.brandExclusions.map(entry => entry.brandId));
    const current = new Set(pool.brands.map(entry => entry.brandId));
    const desired = scope.filter(id => !excluded.has(id));
    const missing = desired.filter(id => !current.has(id));
    if (desired.length === current.size && !missing.length) return;
    if (await this.hasOpenExecution(tx, pool.id)) return;
    await tx.autoOpenPoolBrand.deleteMany({
      where: { poolId: pool.id, ...(desired.length ? { brandId: { notIn: desired } } : {}) },
    });
    if (missing.length) {
      await tx.autoOpenPoolBrand.createMany({
        data: missing.map(brandId => ({ poolId: pool.id, brandId })), skipDuplicates: true,
      });
    }
  }

  async list() {
    await this.ensureManagedKaPools();
    const pools = await this.prisma.autoOpenPool.findMany({
      include: {
        ...POOL_INCLUDE,
        executions: {
          orderBy: { createdAt: 'desc' }, take: 1,
          select: {
            id: true, createdAt: true, dryRun: true, status: true, totalShops: true,
            shopsOpened: true, shopsWouldOpen: true, shopsUnverified: true,
            shopsPendingVerification: true, verificationStartedAt: true,
            shopsFailed: true, shopsSkippedEmergency: true, shopsSkippedCrClosure: true,
          },
        },
      },
      orderBy: { createdAt: 'desc' },
    });
    const summaries = await this.selection.summarizePools(pools.map(pool => pool.id));
    return pools.map(({ executions, ...pool }) => ({
      ...pool,
      lastExecution: executions?.[0] ?? null,
      storeSummary: summaries.byPool.get(pool.id)
        ?? emptyAutoOpenStoreSummary(summaries.calculatedAt),
      brands: pool.brands.map(association => ({
        ...association,
        storeSummary: summaries.byPoolBrand.get(
          autoOpenPoolBrandSummaryKey(pool.id, association.brandId),
        ) ?? emptyAutoOpenStoreSummary(summaries.calculatedAt),
      })),
    }));
  }

  async findOne(id: string) {
    const pool = await this.prisma.autoOpenPool.findUnique({ where: { id }, include: POOL_INCLUDE });
    if (!pool) throw new NotFoundException('Auto Open pool not found');
    return pool;
  }

  async create(dto: CreatePoolDto) {
    this.assertTimezone(dto.timezone ?? 'America/Mexico_City');
    const { brandIds, webhookId, dryRun, ...rest } = dto;
    return this.prisma.autoOpenPool.create({
      data: {
        ...rest,
        active: false,
        dryRun: dryRun ?? true,
        webhook: webhookId ? { connect: { id: webhookId } } : undefined,
        brands: { create: brandIds.map(brandId => ({ brandId })) },
      },
      include: POOL_INCLUDE,
    });
  }

  async update(id: string, dto: UpdatePoolDto) {
    if (dto.timezone !== undefined) this.assertTimezone(dto.timezone);

    const {
      brandIds,
      includeBrandIds,
      excludeBrandIds,
      webhookId,
      country,
      ...rest
    } = dto;
    const hasManagedBrandDelta = includeBrandIds !== undefined || excludeBrandIds !== undefined;
    return this.prisma.$transaction(async tx => {
      await this.lockPoolForUpdate(tx, id);
      const existing = await tx.autoOpenPool.findUnique({
        where: { id },
        include: POOL_INCLUDE,
      });
      if (!existing) throw new NotFoundException('Auto Open pool not found');

      const nextDryRun = dto.dryRun ?? existing.dryRun;
      const nextActive = dto.active ?? existing.active;
      if (nextActive && !nextDryRun && !this.remoteWritesEnabled()) {
        throw new BadRequestException(
          'Live Auto Open is disabled on this server. Enable AUTO_OPEN_REMOTE_WRITE_ENABLED only after a dry-run review.',
        );
      }

      if (existing.managedKey) {
        if (brandIds !== undefined) {
          throw new ConflictException(
            'Managed KA pool membership requires includeBrandIds/excludeBrandIds deltas; reload the pool before saving',
          );
        }
        if (hasManagedBrandDelta) {
          const included = [...new Set(includeBrandIds ?? [])];
          const excluded = [...new Set(excludeBrandIds ?? [])];
          const includedSet = new Set(included);
          const overlap = excluded.filter(brandId => includedSet.has(brandId));
          if (overlap.length) {
            throw new BadRequestException(
              `A brand cannot be both included and excluded: ${overlap.join(', ')}`,
            );
          }
          const touchedBrandIds = [...included, ...excluded];
          if (touchedBrandIds.length) {
            const eligibleBrands = await tx.brand.findMany({
              where: {
                id: { in: touchedBrandIds },
                country: existing.country,
                kaType: KaType.KA,
                deletedAt: null,
              },
              select: { id: true, brandId: true },
            });
            if (eligibleBrands.some(brand => !inManagedScope(existing.managedKey!, brand.brandId))) {
              throw new BadRequestException('OXXO México and the rest of Mexico have separate Auto Open groups');
            }
            const eligibleBrandIds = new Set(eligibleBrands.map(brand => brand.id));
            const invalidBrandIds = touchedBrandIds.filter(brandId => !eligibleBrandIds.has(brandId));
            if (invalidBrandIds.length) {
              throw new BadRequestException(
                `Managed KA pools can only change active KA brands from ${existing.country}: ${invalidBrandIds.join(', ')}`,
              );
            }
          }
          const [currentMemberships, currentExclusions] = touchedBrandIds.length
            ? await Promise.all([
              tx.autoOpenPoolBrand.findMany({
                where: { poolId: id, brandId: { in: touchedBrandIds } },
                select: { brandId: true },
              }),
              tx.autoOpenPoolBrandExclusion.findMany({
                where: { poolId: id, brandId: { in: touchedBrandIds } },
                select: { brandId: true },
              }),
            ])
            : [[], []];
          const currentMembershipIds = new Set(currentMemberships.map(value => value.brandId));
          const currentExclusionIds = new Set(currentExclusions.map(value => value.brandId));
          const actualIncluded = included.filter(brandId => (
            !currentMembershipIds.has(brandId) || currentExclusionIds.has(brandId)
          ));
          const actualExcluded = excluded.filter(brandId => (
            currentMembershipIds.has(brandId) || !currentExclusionIds.has(brandId)
          ));
          if (actualIncluded.length || actualExcluded.length) {
            await this.assertNoActiveMembershipChange(tx, id);
          }
          if (actualIncluded.length) {
            await tx.autoOpenPoolBrandExclusion.deleteMany({
              where: { poolId: id, brandId: { in: actualIncluded } },
            });
            await tx.autoOpenPoolBrand.createMany({
              data: actualIncluded.map(brandId => ({ poolId: id, brandId })),
              skipDuplicates: true,
            });
          }
          if (actualExcluded.length) {
            await tx.autoOpenPoolBrandExclusion.createMany({
              data: actualExcluded.map(brandId => ({ poolId: id, brandId })),
              skipDuplicates: true,
            });
            await tx.autoOpenPoolBrand.deleteMany({
              where: { poolId: id, brandId: { in: actualExcluded } },
            });
          }
        }
      } else {
        if (hasManagedBrandDelta) {
          throw new BadRequestException(
            'Custom pools require brandIds replacement and do not accept managed membership deltas',
          );
        }
        if (brandIds !== undefined) {
          const desiredBrandIds = [...new Set(brandIds)];
          const currentMemberships = await tx.autoOpenPoolBrand.findMany({
            where: { poolId: id },
            select: { brandId: true },
          });
          const currentBrandIds = new Set(currentMemberships.map(value => value.brandId));
          const membershipChanged = desiredBrandIds.length !== currentBrandIds.size
            || desiredBrandIds.some(brandId => !currentBrandIds.has(brandId));
          if (membershipChanged) {
            await this.assertNoActiveMembershipChange(tx, id);
            await tx.autoOpenPoolBrand.deleteMany({ where: { poolId: id } });
            if (desiredBrandIds.length > 0) {
              await tx.autoOpenPoolBrand.createMany({
                data: desiredBrandIds.map(brandId => ({ poolId: id, brandId })),
                skipDuplicates: true,
              });
            }
          }
        }
      }

      return tx.autoOpenPool.update({
        where: { id },
        data: {
          ...rest,
          ...(!existing.managedKey && country !== undefined ? { country } : {}),
          webhook: webhookId !== undefined
            ? (webhookId ? { connect: { id: webhookId } } : { disconnect: true })
            : undefined,
        },
        include: POOL_INCLUDE,
      });
    });
  }

  private async lockPoolForUpdate(tx: Prisma.TransactionClient, poolId: string) {
    const rows = await tx.$queryRaw<Array<{ id: string }>>(Prisma.sql`
      SELECT "id"
      FROM "auto_open_pool"
      WHERE "id" = ${poolId}::uuid
      FOR UPDATE
    `);
    if (!rows.length) throw new NotFoundException('Auto Open pool not found');
  }

  private async assertNoActiveMembershipChange(
    tx: Prisma.TransactionClient,
    poolId: string,
  ) {
    const activeExecution = await tx.autoOpenExecution.findFirst({
      where: { poolId, status: { in: ['pending', 'running'] } },
      select: { id: true, status: true },
    });
    if (activeExecution) {
      throw new ConflictException(
        `Pool brands cannot change while Auto Open execution ${activeExecution.id} is ${activeExecution.status}; wait for it to finish and try again`,
      );
    }
  }

  async remove(id: string) {
    const pool = await this.findOne(id);
    if (pool.managedKey) throw new BadRequestException('Managed KA pools cannot be deleted; deactivate them instead');
    return this.prisma.autoOpenPool.delete({ where: { id } });
  }

  async runNow(id: string) {
    await this.ensureManagedKaPools();
    const execution = await this.createPendingExecution(id, null, false);
    if (!execution) throw new Error('Manual Auto Open execution was unexpectedly skipped');
    return this.enqueueExecution(execution);
  }

  async runScheduled(id: string, scheduledSlot: Date) {
    try {
      const execution = await this.createPendingExecution(id, scheduledSlot, true);
      return execution ? await this.enqueueExecution(execution) : null;
    } catch (error) {
      if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') return null;
      throw error;
    }
  }

  async sendNotification(dto: SendNotificationDto) {
    const webhooks = await this.prisma.webhook.findMany({
      where: { id: { in: dto.webhookIds } },
      select: { id: true, name: true },
    });
    const payload = {
      text: dto.title ? `**${dto.title}**` : dto.message,
      ...(dto.title ? { attachments: [{ text: dto.message, ...(dto.color ? { color: dto.color } : {}) }] } : {}),
    };
    await Promise.allSettled(webhooks.map(webhook => this.webhookSender.sendToWebhook(webhook.id, payload)));
    return { sent: webhooks.length, webhooks: webhooks.map(webhook => webhook.name) };
  }

  async listExecutions(poolId: string, page = 1, limit = 20) {
    await this.findOne(poolId);
    const safePage = Math.max(1, page);
    const safeLimit = Math.min(100, Math.max(1, limit));
    const [data, total] = await Promise.all([
      this.prisma.autoOpenExecution.findMany({
        where: { poolId },
        orderBy: { createdAt: 'desc' },
        skip: (safePage - 1) * safeLimit,
        take: safeLimit,
        include: { brandRuns: { orderBy: [{ createdAt: 'asc' }, { id: 'asc' }] } },
      }),
      this.prisma.autoOpenExecution.count({ where: { poolId } }),
    ]);
    return { data, total, page: safePage, limit: safeLimit };
  }

  async getExecution(poolId: string, executionId: string) {
    const execution = await this.prisma.autoOpenExecution.findFirst({
      where: { id: executionId, poolId },
      include: { brandRuns: { orderBy: [{ createdAt: 'asc' }, { id: 'asc' }] } },
    });
    if (!execution) throw new NotFoundException('Auto Open execution not found');
    return execution;
  }

  async exportResults(poolId: string, executionId: string, query: ListAutoOpenResultsDto) {
    const execution = await this.prisma.autoOpenExecution.findFirst({
      where: { id: executionId, poolId }, select: { status: true },
    });
    if (!execution) throw new NotFoundException('Auto Open execution not found');
    if (execution.status === 'pending' || execution.status === 'running') {
      throw new ConflictException('The run must finish before exporting results');
    }
    return exportOpenResults(this.prisma, executionId, query);
  }

  async listResults(poolId: string, executionId: string, query: ListAutoOpenResultsDto) {
    const execution = await this.prisma.autoOpenExecution.findFirst({
      where: { id: executionId, poolId }, select: { id: true },
    });
    if (!execution) throw new NotFoundException('Auto Open execution not found');
    const limit = 25;
    const page = query.page ?? 1;
    const where = openResultFilter(executionId, query);
    const [data, total] = await this.prisma.$transaction([
      this.prisma.autoOpenShopResult.findMany({
        where, take: limit, skip: (page - 1) * limit,
        orderBy: [{ brandRun: { brandName: 'asc' } }, { shopId: 'asc' }, { brandRunId: 'asc' }],
        include: { brandRun: { select: { brandName: true } } },
      }),
      this.prisma.autoOpenShopResult.count({ where }),
    ]);
    return { data, total, page, limit };
  }

  async listStores(poolId: string, query: ListAutoOpenStoresDto) {
    await this.findOne(poolId);
    return this.selection.listPoolStores(poolId, query);
  }

  private async createPendingExecution(
    poolId: string,
    scheduledSlot: Date | null,
    skipIfActive: boolean,
  ) {
    return this.prisma.$transaction(async tx => {
      await this.lockPoolForUpdate(tx, poolId);
      const pool = await tx.autoOpenPool.findUnique({
        where: { id: poolId },
        select: {
          id: true, active: true, dryRun: true, managedKey: true,
          brands: { select: { brandId: true, brand: { select: { brandId: true } } } },
        },
      });
      if (!pool) throw new NotFoundException('Auto Open pool not found');
      if (scheduledSlot && !pool.active) return null;

      if (pool.managedKey === OXXO_MX_POOL) {
        const [only] = pool.brands;
        if (pool.brands.length !== 1 || only.brand.brandId !== OXXO_MX_BRAND_ID) {
          if (skipIfActive) return null;
          throw new BadRequestException('OXXO México is not included in its Auto Open group');
        }
        // On a repeated scheduler tick during the cutover, the previous MX
        // execution may already have sent OXXO for this same slot.
        if (scheduledSlot && await tx.autoOpenBrandExecution.findFirst({
          where: {
            brandId: only.brandId, execution: { scheduledSlot, pool: { managedKey: 'ka-MX' } },
          },
          select: { id: true },
        })) return null;
      }

      const remoteWritesEnabled = !pool.dryRun && this.remoteWritesEnabled();
      if (!pool.dryRun && !remoteWritesEnabled) {
        throw new BadRequestException('Live Auto Open is disabled on this server');
      }
      const active = await tx.autoOpenExecution.findFirst({
        where: { poolId, status: { in: ['pending', 'running'] } },
        select: { id: true, status: true },
      });
      if (active) {
        if (skipIfActive) return null;
        throw new BadRequestException(
          `Auto Open pool already has an active ${active.status} execution: ${active.id}`,
        );
      }
      const execution = await tx.autoOpenExecution.create({
        data: {
          poolId,
          status: 'pending',
          dryRun: pool.dryRun,
          remoteWritesEnabled,
          shopsUnverified: 0,
          scheduledSlot,
        },
      });
      return { execution, managedKey: pool.managedKey };
    });
  }

  private async enqueueExecution<T extends { id: string }>({ execution, managedKey }: { execution: T; managedKey: string | null }): Promise<T> {
    try {
      await autoOpenQueue(managedKey, this.queue, this.oxxoQueue).add('prepare-pool', { executionId: execution.id }, {
        jobId: `auto-open-prepare-${execution.id}`,
        attempts: 1,
        removeOnComplete: 500,
        removeOnFail: 500,
      });
    } catch (error) {
      await this.prisma.autoOpenExecution.update({
        where: { id: execution.id },
        data: { status: 'failed', finishedAt: new Date(), logs: { error: `Queue error: ${(error as Error).message}` } },
      });
      throw error;
    }
    return execution;
  }

  private assertTimezone(timezone: string) {
    try {
      new Intl.DateTimeFormat('en-US', { timeZone: timezone }).format(new Date());
    } catch {
      throw new BadRequestException(`Invalid timezone: ${timezone}`);
    }
  }
}
