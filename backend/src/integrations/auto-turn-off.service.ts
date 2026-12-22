import { BadRequestException, ConflictException, ForbiddenException, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { InjectQueue } from '@nestjs/bullmq';
import { Queue } from 'bullmq';
import { AutoOpenStatus, AutoTurnOffRule, Country, Prisma } from '@prisma/client';
import { JobPrismaService } from '../prisma/prisma.service';
import { JwtUser } from '../auth/types/jwt-user.interface';
import { CreateAutoTurnOffPoolDto } from './dto/create-auto-turn-off-pool.dto';
import { UpdateAutoTurnOffPoolDto } from './dto/update-auto-turn-off-pool.dto';
import { CreateAutoTurnOffRuleDto } from './dto/create-auto-turn-off-rule.dto';
import { UpdateAutoTurnOffRuleDto } from './dto/update-auto-turn-off-rule.dto';
import { AutoTurnOffUpcGroupDto } from './dto/auto-turn-off-upc-group.dto';
import { timezoneForCountry } from './auto-fetch-time.util';
import { rejectionMinutes, REJECTION_MINUTES_KEY, RejectionPolicyDto } from './auto-turn-off-rejection-policy';
import { AutoTurnOffScheduleMode, nextAutoTurnOffOccurrence } from './auto-turn-off-time.util';

const RULE_INCLUDE = {
  brand: { select: { id: true, brandId: true, brandName: true, country: true } },
  createdBy: { select: { id: true, name: true, email: true } },
  updatedBy: { select: { id: true, name: true, email: true } },
  executions: {
    select: {
      id: true,
      status: true,
      currentStep: true,
      progressCurrent: true,
      progressTotal: true,
      progressPercent: true,
      totalShops: true,
      shopsSucceeded: true,
      shopsPartial: true,
      shopsFailed: true,
      itemsTurnedOff: true,
      itemsFailed: true,
      errorMessage: true,
      cancelledAt: true,
      startedAt: true,
      finishedAt: true,
    },
    orderBy: { createdAt: 'desc' as const },
    take: 1,
  },
};

const POOL_INCLUDE = {
  webhook: { select: { id: true, name: true } },
  rules: { include: RULE_INCLUDE, orderBy: { createdAt: 'asc' as const } },
};

type StoredUpcGroup = {
  id: string;
  name: string;
  responsibleId: string;
  responsibleName: string;
  upcs: string[];
  active: boolean;
  createdById: string;
  createdByName: string;
  updatedById: string;
  updatedByName: string;
  createdAt: string;
  updatedAt: string;
};

@Injectable()
export class AutoTurnOffService {
  private readonly logger = new Logger(AutoTurnOffService.name);

  constructor(
    private readonly prisma: JobPrismaService,
    @InjectQueue('auto-turn-off-MX') private readonly mexicoQueue: Queue,
    @InjectQueue('auto-turn-off-CO') private readonly colombiaQueue: Queue,
    @InjectQueue('auto-turn-off-CR') private readonly costaRicaQueue: Queue,
    @InjectQueue('auto-turn-off-shop') private readonly shopQueue: Queue,
  ) {}

  private async requireSuperAdmin(user: JwtUser) {
    if (!user.roles.includes('super_admin') || !await this.prisma.account.findFirst({
      where: { id: user.id, deletedAt: null, roles: { has: 'super_admin' } },
      select: { id: true },
    })) throw new ForbiddenException('Super administrator required');
  }

  async getRejectionPolicy(user: JwtUser) {
    await this.requireSuperAdmin(user);
    return { minutes: await rejectionMinutes(await this.shopQueue.client) };
  }

  async setRejectionPolicy(user: JwtUser, { minutes }: RejectionPolicyDto) {
    await this.requireSuperAdmin(user);
    const store = await this.shopQueue.client;
    await store.set(REJECTION_MINUTES_KEY, String(minutes));
    this.logger.log(`Auto Turn Off rejection window set to ${minutes} min by ${user.id}`);
    return { minutes };
  }

  listPools() {
    return this.prisma.autoTurnOffPool.findMany({
      include: POOL_INCLUDE,
      orderBy: { createdAt: 'desc' },
    });
  }

  listResponsibles(user: JwtUser) {
    return this.prisma.account.findMany({
      where: {
        deletedAt: null,
        ...(!user.roles.includes('super_admin') ? {
          OR: [{ id: user.id }, ...(user.sectionId ? [{ sectionId: user.sectionId }] : [])],
        } : {}),
      },
      select: { id: true, name: true, email: true },
      orderBy: { name: 'asc' },
    });
  }

  async findPool(id: string) {
    const pool = await this.prisma.autoTurnOffPool.findUnique({ where: { id }, include: POOL_INCLUDE });
    if (!pool) throw new NotFoundException('Auto turn off pool not found');
    return pool;
  }

  createPool(dto: CreateAutoTurnOffPoolDto) {
    const { webhookId, ...data } = dto;
    return this.prisma.autoTurnOffPool.create({
      data: {
        ...data,
        webhook: webhookId ? { connect: { id: webhookId } } : undefined,
      },
      include: POOL_INCLUDE,
    });
  }

  async updatePool(id: string, dto: UpdateAutoTurnOffPoolDto) {
    const current = await this.findPool(id);
    if (dto.country && dto.country !== current.country && current.rules.length > 0) {
      throw new BadRequestException('Pool country cannot be changed while it contains rules');
    }
    const { webhookId, ...data } = dto;
    const wasActivated = current.active === false && dto.active === true;

    return this.prisma.$transaction(async tx => {
      if (wasActivated) {
        const activeRules = await tx.autoTurnOffRule.findMany({
          where: { poolId: id, active: true },
          select: { id: true, startsAt: true, intervalMinutes: true, scheduleMode: true, executionTimes: true },
        });
        await Promise.all(activeRules.map(rule => tx.autoTurnOffRule.update({
          where: { id: rule.id },
          data: {
            nextRunAt: nextAutoTurnOffOccurrence({
              ...rule,
              timezone: timezoneForCountry(current.country),
            }),
          },
        })));
      }

      return tx.autoTurnOffPool.update({
        where: { id },
        data: {
          ...data,
          webhook: webhookId !== undefined
            ? (webhookId ? { connect: { id: webhookId } } : { disconnect: true })
            : undefined,
        },
        include: POOL_INCLUDE,
      });
    });
  }

  async removePool(id: string) {
    await this.findPool(id);
    return this.prisma.autoTurnOffPool.delete({ where: { id } });
  }

  async createRule(poolId: string, dto: CreateAutoTurnOffRuleDto, userId: string) {
    const pool = await this.findPool(poolId);
    const shopIds = this.normalizeShopIds(dto.shopIds);
    const groups = await this.prepareUpcGroups(
      dto.upcGroups ?? [{ name: 'Original', responsibleId: userId, upcs: dto.upcs ?? [] }],
      [],
      userId,
    );
    const upcs = this.activeGroupUpcs(groups);
    const scheduleMode = dto.scheduleMode ?? 'interval';
    const intervalMinutes = dto.intervalMinutes ?? 10;
    const executionTimes = scheduleMode === 'daily_times'
      ? this.normalizeExecutionTimes(dto.executionTimes ?? [])
      : [];
    await this.validateBrand(dto.brandId, pool.country);
    this.validateEndpointLimits(dto.stockEndpoint, intervalMinutes, upcs.length, scheduleMode, executionTimes);
    const startsAt = new Date(dto.startsAt);
    const endsAt = dto.endsAt ? new Date(dto.endsAt) : null;
    this.validateLifetime(startsAt, endsAt, dto.active ?? true);
    if (dto.active ?? true) await this.validateNoActiveShopConflicts(shopIds, dto.stockEndpoint, upcs, dto.stockValue ?? 0, startsAt, endsAt);

    const rule = await this.prisma.autoTurnOffRule.create({
      data: {
        poolId,
        brandId: dto.brandId,
        name: dto.name.trim(),
        active: dto.active ?? true,
        scheduleMode,
        intervalMinutes,
        executionTimes,
        upcs,
        upcGroups: groups,
        shopIds,
        resolvedShopIds: {},
        stockEndpoint: dto.stockEndpoint,
        stockValue: dto.stockValue ?? 0,
        startsAt,
        endsAt,
        nextRunAt: nextAutoTurnOffOccurrence({
          startsAt,
          intervalMinutes,
          scheduleMode,
          executionTimes,
          timezone: timezoneForCountry(pool.country),
        }),
        createdById: userId,
        updatedById: userId,
      },
      include: RULE_INCLUDE,
    });
    if (pool.active) await this.startShutdown(rule);
    return rule;
  }

  async findRule(id: string) {
    const rule = await this.prisma.autoTurnOffRule.findUnique({ where: { id }, include: RULE_INCLUDE });
    if (!rule) throw new NotFoundException('Auto turn off rule not found');
    return rule;
  }

  async updateRule(id: string, dto: UpdateAutoTurnOffRuleDto, userId: string) {
    const current = await this.findRule(id);
    if (dto.expectedConfigVersion !== undefined && dto.expectedConfigVersion !== current.configVersion) {
      throw new ConflictException('Rule was modified by another user. Reload it before saving.');
    }
    const pool = await this.findPool(current.poolId);
    const brandId = dto.brandId ?? current.brandId;
    const shopIds = dto.shopIds ? this.normalizeShopIds(dto.shopIds) : current.shopIds;
    const existingGroups = this.storedUpcGroups(current.upcGroups) ?? [{
      id: current.id,
      name: 'Original',
      responsibleId: current.createdById,
      responsibleName: current.createdBy.name || current.createdBy.email,
      upcs: current.upcs,
      active: true,
      createdById: current.createdById,
      createdByName: current.createdBy.name || current.createdBy.email,
      updatedById: current.updatedById,
      updatedByName: current.updatedBy.name || current.updatedBy.email,
      createdAt: current.createdAt.toISOString(),
      updatedAt: current.updatedAt.toISOString(),
    }];
    if (dto.upcs && current.upcGroups && !this.sameValues(this.normalizeUpcs(dto.upcs), current.upcs)) {
      throw new BadRequestException('Edit UPC groups to change this rule’s UPCs');
    }
    const groupInputs = dto.upcGroups ?? (dto.upcs && !current.upcGroups
      ? [{ ...existingGroups[0], upcs: dto.upcs }]
      : undefined);
    const groups = groupInputs
      ? await this.prepareUpcGroups(groupInputs, existingGroups, userId)
      : existingGroups;
    const upcs = groupInputs ? this.activeGroupUpcs(groups) : current.upcs;
    const stockEndpoint = dto.stockEndpoint ?? current.stockEndpoint;
    const intervalMinutes = dto.intervalMinutes ?? current.intervalMinutes;
    const scheduleMode = dto.scheduleMode ?? current.scheduleMode;
    const executionTimes = scheduleMode === 'daily_times'
      ? this.normalizeExecutionTimes(dto.executionTimes ?? current.executionTimes)
      : [];
    await this.validateBrand(brandId, pool.country);
    this.validateEndpointLimits(stockEndpoint, intervalMinutes, upcs.length, scheduleMode, executionTimes);

    const intervalChanged = dto.intervalMinutes !== undefined && dto.intervalMinutes !== current.intervalMinutes;
    const scheduleChanged = dto.scheduleMode !== undefined && dto.scheduleMode !== current.scheduleMode;
    const timesChanged = dto.executionTimes !== undefined
      && executionTimes.join(',') !== current.executionTimes.join(',');
    const startChanged = dto.startsAt !== undefined
      && new Date(dto.startsAt).getTime() !== current.startsAt.getTime();
    const wasActivated = current.active === false && dto.active === true;
    const startsAt = dto.startsAt ? new Date(dto.startsAt) : current.startsAt;
    const endsAt = dto.endsAt === undefined
      ? current.endsAt
      : (dto.endsAt ? new Date(dto.endsAt) : null);
    this.validateLifetime(startsAt, endsAt, dto.active ?? current.active);
    if (dto.active ?? current.active) await this.validateNoActiveShopConflicts(
      shopIds, stockEndpoint, upcs, dto.stockValue ?? current.stockValue, startsAt, endsAt, id,
    );

    try {
      const updated = await this.prisma.autoTurnOffRule.update({
      where: dto.expectedConfigVersion !== undefined ? { id, configVersion: current.configVersion } : { id },
      data: {
        name: dto.name?.trim(),
        brandId: dto.brandId,
        upcs,
        upcGroups: groupInputs ? groups : undefined,
        configVersion: { increment: 1 },
        shopIds,
        resolvedShopIds: dto.shopIds !== undefined || dto.brandId !== undefined ? {} : undefined,
        stockEndpoint: dto.stockEndpoint,
        stockValue: dto.stockValue,
        scheduleMode: dto.scheduleMode,
        executionTimes,
        startsAt: dto.startsAt ? startsAt : undefined,
        endsAt: dto.endsAt === undefined ? undefined : endsAt,
        intervalMinutes: dto.intervalMinutes,
        active: dto.active,
        updatedById: userId,
        nextRunAt: intervalChanged || scheduleChanged || timesChanged || startChanged || wasActivated
          ? nextAutoTurnOffOccurrence({
              startsAt,
              intervalMinutes,
              scheduleMode,
              executionTimes,
              timezone: timezoneForCountry(pool.country),
            })
          : undefined,
      },
      include: RULE_INCLUDE,
      });
      const added = (before: string[], after: string[]) => {
        const previous = new Set(before);
        return after.some(value => !previous.has(value));
      };
      if (pool.active && (wasActivated || brandId !== current.brandId || current.stockValue !== updated.stockValue
        || added(current.upcs, upcs) || added(current.shopIds, shopIds))) {
        await this.startShutdown(updated);
      }
      return updated;
    } catch (error) {
      if (dto.expectedConfigVersion !== undefined && (error as { code?: string }).code === 'P2025') {
        throw new ConflictException('Rule was modified by another user. Reload it before saving.');
      }
      throw error;
    }
  }

  async removeRule(id: string) {
    await this.findRule(id);
    return this.prisma.autoTurnOffRule.delete({ where: { id } });
  }

  async runRuleNow(id: string) {
    const rule = await this.findRule(id);
    const now = new Date();
    if (rule.startsAt > now) throw new BadRequestException('This rule has not reached its start date yet');
    if (rule.endsAt && rule.endsAt <= now) {
      if (rule.active) await this.prisma.autoTurnOffRule.update({ where: { id }, data: { active: false, configVersion: { increment: 1 } } });
      throw new BadRequestException('This rule has already reached its automatic end date');
    }
    await this.validateNoActiveShopConflicts(rule.shopIds, rule.stockEndpoint, rule.upcs, rule.stockValue, now, rule.endsAt, id);
    const activeExecution = await this.prisma.autoTurnOffExecution.findFirst({
      where: { ruleId: id, status: { in: ['pending', 'running'] } },
      select: { id: true },
    });
    if (activeExecution) throw new BadRequestException('This rule already has an execution pending or running');
    if (rule.stockEndpoint === 'setStock'
      && rule.lastRunAt
      && Date.now() - rule.lastRunAt.getTime() < 10 * 60_000) {
      throw new BadRequestException('This rule is inside the 10-minute Stock API cooldown');
    }
    return this.enqueueExecution(rule.poolId, rule.id, 'manual');
  }

  async stopRule(id: string, userId: string) {
    const [rule, user] = await Promise.all([
      this.findRule(id),
      this.prisma.account.findUnique({ where: { id: userId }, select: { name: true, email: true } }),
    ]);
    const executions = await this.prisma.autoTurnOffExecution.findMany({
      where: { ruleId: id, status: { in: ['pending', 'running'] } },
      select: { id: true, shops: { select: { id: true } } },
    });
    const stoppedBy = user?.name || user?.email || userId;
    const message = `Stopped by ${stoppedBy}`;
    const now = new Date();

    await this.prisma.$transaction([
      this.prisma.autoTurnOffRule.update({
        where: { id: rule.id },
        data: { active: false, updatedById: userId, configVersion: { increment: 1 } },
      }),
      this.prisma.autoTurnOffExecution.updateMany({
        where: { id: { in: executions.map(execution => execution.id) }, status: { in: ['pending', 'running'] } },
        data: {
          status: 'cancelled',
          currentStep: 'cancelled',
          errorMessage: message,
          cancelledById: userId,
          cancelledAt: now,
          finishedAt: now,
        },
      }),
      this.prisma.autoTurnOffShopExecution.updateMany({
        where: {
          executionId: { in: executions.map(execution => execution.id) },
          status: { in: ['pending', 'running'] },
        },
        data: { status: 'cancelled', currentStep: 'cancelled', finishedAt: now },
      }),
    ]);

    await Promise.allSettled([
      ...executions.flatMap(execution => this.coordinatorQueues().map(queue => this.removeWaitingJob(queue, execution.id))),
      ...executions.map(execution => this.removeWaitingJob(this.shopQueue, `advance-${execution.id}`)),
      ...executions.flatMap(execution => execution.shops.flatMap(shop => [
        this.removeWaitingJob(this.shopQueue, shop.id),
        this.removeWaitingJob(this.shopQueue, `${shop.id}-local`),
        this.removeWaitingJob(this.shopQueue, `${shop.id}-menu`),
      ])),
    ]);

    return {
      ruleId: id,
      stoppedExecutions: executions.length,
      status: executions.length > 0 ? 'cancelled' : 'inactive',
      message: executions.length > 0
        ? 'Cancellation requested. Active workers will stop before their next external API step.'
        : 'Rule deactivated; there was no running execution.',
    };
  }

  // Keep explicit future starts and daily schedules. A new or expanded interval
  // shutdown goes straight to the queue, without waiting for the next cron tick.
  private async startShutdown(rule: AutoTurnOffRule) {
    const now = new Date();
    if (!rule.active || rule.stockValue !== 0 || rule.scheduleMode !== 'interval'
      || rule.startsAt > now || (rule.endsAt && rule.endsAt <= now)) return;
    const earliest = rule.stockEndpoint === 'setStock' && rule.lastRunAt
      ? new Date(Math.max(now.getTime(), rule.lastRunAt.getTime() + 600_000)) : now;
    if (earliest <= now) {
      try {
        await this.enqueueExecution(rule.poolId, rule.id, 'immediate');
        return;
      } catch (error) {
        // The unique active-execution index also protects edits during a run.
        this.logger.warn(`Deferred shutdown ${rule.id}: ${(error as Error).message}`);
      }
    }
    await this.prisma.autoTurnOffRule.updateMany({
      where: { id: rule.id, active: true, configVersion: rule.configVersion },
      data: { nextRunAt: earliest },
    });
  }

  async enqueueExecution(poolId: string, ruleId: string, trigger: 'manual' | 'scheduled' | 'immediate') {
    const pool = await this.prisma.autoTurnOffPool.findUnique({ where: { id: poolId }, select: { country: true } });
    if (!pool) throw new NotFoundException('Auto turn off pool not found');
    let execution;
    try {
      execution = await this.prisma.autoTurnOffExecution.create({
        data: {
          poolId,
          ruleId,
          trigger,
          status: 'pending',
          currentStep: 'queued',
          progressCurrent: 0,
          progressTotal: 1,
          progressPercent: 0,
        },
      });
    } catch (error) {
      if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') {
        throw new BadRequestException('This rule already has an execution pending or running');
      }
      throw error;
    }
    try {
      // DiDi only accepts one Stock API request per store every 10 minutes.
      // Disable BullMQ's global quick retries to avoid violating that limit.
      await this.coordinatorQueue(pool.country).add('turn-off-items', { executionId: execution.id }, {
        jobId: execution.id, attempts: 1, lifo: trigger !== 'scheduled',
      });
      return execution;
    } catch (error) {
      await this.prisma.autoTurnOffExecution.update({
        where: { id: execution.id },
        data: {
          status: 'failed',
          currentStep: 'failed',
          progressPercent: 100,
          errorMessage: (error as Error).message,
          finishedAt: new Date(),
          logs: { error: (error as Error).message },
        },
      });
      throw error;
    }
  }

  async recoverStaleExecutions(staleMinutes = 15) {
    const cutoff = new Date(Date.now() - staleMinutes * 60_000);
    const staleExecutions = await this.prisma.autoTurnOffExecution.findMany({
      where: {
        status: { in: ['pending', 'running'] },
        OR: [
          { status: 'pending', createdAt: { lt: cutoff } },
          {
            status: 'running',
            startedAt: { lt: cutoff },
            shops: { none: { updatedAt: { gte: cutoff } } },
          },
        ],
      },
      select: {
        id: true,
        status: true,
        progressTotal: true,
        shops: {
          select: {
            status: true,
            itemsSucceeded: true,
            itemsFailed: true,
          },
        },
      },
    });

    let recovered = 0;
    for (const execution of staleExecutions) {
      const shopsSucceeded = execution.shops.filter(shop => shop.status === 'done').length;
      const shopsPartial = execution.shops.filter(shop => shop.status === 'partial_success').length;
      const shopsFailed = execution.shops.length - shopsSucceeded - shopsPartial;
      const itemsSucceeded = execution.shops.reduce((sum, shop) => sum + shop.itemsSucceeded, 0);
      const itemsFailed = execution.shops.reduce((sum, shop) => sum + shop.itemsFailed, 0);
      const finalStatus = itemsSucceeded > 0 ? 'partial_success' : 'failed';
      const message = `Recovered interrupted execution after ${staleMinutes} minutes without progress`;

      const claimed = await this.prisma.$transaction(async tx => {
        const updated = await tx.autoTurnOffExecution.updateMany({
          where: {
            id: execution.id,
            status: { in: ['pending', 'running'] },
            OR: [
              { status: 'pending', createdAt: { lt: cutoff } },
              {
                status: 'running',
                startedAt: { lt: cutoff },
                shops: { none: { updatedAt: { gte: cutoff } } },
              },
            ],
          },
          data: {
            status: finalStatus,
            currentStep: 'recovered_interrupted',
            finishedAt: new Date(),
            shopsSucceeded,
            shopsPartial,
            shopsFailed,
            itemsTurnedOff: itemsSucceeded,
            itemsFailed,
            progressCurrent: execution.progressTotal,
            progressPercent: 100,
            errorMessage: message,
          },
        });
        if (updated.count === 0) return false;
        await tx.autoTurnOffShopExecution.updateMany({
          where: {
            executionId: execution.id,
            status: { in: ['pending', 'running'] },
          },
          data: {
            status: 'cancelled',
            currentStep: 'recovered_interrupted',
            finishedAt: new Date(),
          },
        });
        return true;
      });
      if (claimed) recovered += 1;
    }
    return recovered;
  }

  async listExecutions(poolId: string, page = 1, limit = 20) {
    await this.findPool(poolId);
    const safeLimit = Math.min(Math.max(limit, 1), 100);
    const safePage = Math.max(page, 1);
    const where = { poolId };
    const [data, total] = await Promise.all([
      this.prisma.autoTurnOffExecution.findMany({
        where,
        include: { rule: { select: { id: true, name: true, brand: { select: { brandName: true } } } } },
        orderBy: { createdAt: 'desc' },
        skip: (safePage - 1) * safeLimit,
        take: safeLimit,
      }),
      this.prisma.autoTurnOffExecution.count({ where }),
    ]);
    return { data, total, page: safePage, limit: safeLimit };
  }

  async listExecutionShops(executionId: string, page = 1, limit = 50, status?: string) {
    const execution = await this.prisma.autoTurnOffExecution.findUnique({
      where: { id: executionId },
      select: { id: true, rule: { select: { upcs: true } } },
    });
    if (!execution) throw new NotFoundException('Auto turn off execution not found');

    const allowedStatuses: string[] = Object.values(AutoOpenStatus);
    if (status && !allowedStatuses.includes(status)) {
      throw new BadRequestException(`Invalid shop execution status: ${status}`);
    }

    const safeLimit = Math.min(Math.max(limit, 1), 200);
    const safePage = Math.max(page, 1);
    const where: Prisma.AutoTurnOffShopExecutionWhereInput = {
      executionId,
      ...(status ? { status: status as AutoOpenStatus } : {}),
    };
    const [data, total] = await Promise.all([
      this.prisma.autoTurnOffShopExecution.findMany({
        where,
        select: {
          id: true,
          shopId: true,
          appShopId: true,
          status: true,
          currentStep: true,
          itemsSucceeded: true,
          itemsFailed: true,
          result: true,
          startedAt: true,
          finishedAt: true,
        },
        orderBy: { createdAt: 'asc' },
        skip: (safePage - 1) * safeLimit,
        take: safeLimit,
      }),
      this.prisma.autoTurnOffShopExecution.count({ where }),
    ]);
    return { data, total, page: safePage, limit: safeLimit, requestedUpcs: execution.rule.upcs };
  }

  private unique(values: string[]) {
    return [...new Set(values)];
  }

  private storedUpcGroups(value: Prisma.JsonValue | null): StoredUpcGroup[] | null {
    return Array.isArray(value) ? value as unknown as StoredUpcGroup[] : null;
  }

  private sameValues(left: string[], right: string[]) {
    return left.length === right.length && left.every(value => right.includes(value));
  }

  private activeGroupUpcs(groups: StoredUpcGroup[]) {
    const upcs = new Set<string>();
    for (const group of groups.filter(group => group.active)) {
      for (const upc of group.upcs) {
        if (upcs.has(upc)) throw new BadRequestException(`UPC ${upc} belongs to more than one active group`);
        upcs.add(upc);
      }
    }
    if (upcs.size === 0) throw new BadRequestException('At least one active UPC group is required');
    if (upcs.size > 5000) throw new BadRequestException('A rule can contain at most 5,000 active UPCs');
    return [...upcs];
  }

  private async prepareUpcGroups(
    inputs: AutoTurnOffUpcGroupDto[],
    existing: StoredUpcGroup[],
    userId: string,
  ): Promise<StoredUpcGroup[]> {
    if (inputs.length === 0 || inputs.length > 100) {
      throw new BadRequestException('A rule needs between 1 and 100 UPC groups');
    }
    const ids = inputs.map(group => group.id ?? randomUUID());
    if (new Set(ids).size !== ids.length) throw new BadRequestException('Duplicate UPC group ID');
    const existingById = new Map(existing.map(group => [group.id, group]));
    if (existing.some(group => !ids.includes(group.id))) {
      throw new BadRequestException('Deactivate an existing UPC group instead of removing it');
    }
    const accounts = await this.prisma.account.findMany({
      where: { id: { in: [...new Set([userId, ...inputs.map(group => group.responsibleId)])] } },
      select: { id: true, name: true, email: true, deletedAt: true, sectionId: true, roles: true },
    });
    const byId = new Map(accounts.map(account => [account.id, account]));
    const actor = byId.get(userId);
    if (!actor) throw new BadRequestException('Editor account not found');
    const now = new Date().toISOString();
    return inputs.map((input, index) => {
      const previous = existingById.get(ids[index]);
      const responsible = byId.get(input.responsibleId);
      if (!responsible || (responsible.deletedAt && previous?.responsibleId !== responsible.id)) {
        throw new BadRequestException(`Responsible account not found for group ${index + 1}`);
      }
      if (previous?.responsibleId !== responsible.id && !actor.roles.includes('super_admin')
        && responsible.id !== actor.id && (!actor.sectionId || responsible.sectionId !== actor.sectionId)) {
        throw new BadRequestException(`Responsible account is outside your section for group ${index + 1}`);
      }
      const name = input.name.trim();
      if (!name) throw new BadRequestException(`Group ${index + 1} needs a name`);
      const upcs = this.normalizeUpcs(input.upcs);
      const active = input.active ?? true;
      const changed = !previous || previous.name !== name || previous.responsibleId !== responsible.id
        || previous.active !== active || !this.sameValues(previous.upcs, upcs);
      return {
        id: ids[index], name, responsibleId: responsible.id,
        responsibleName: responsible.name || responsible.email,
        upcs, active,
        createdById: previous?.createdById ?? userId,
        createdByName: previous?.createdByName ?? (actor.name || actor.email),
        updatedById: changed ? userId : previous.updatedById,
        updatedByName: changed ? (actor.name || actor.email) : previous.updatedByName,
        createdAt: previous?.createdAt ?? now,
        updatedAt: changed ? now : previous.updatedAt,
      };
    });
  }

  private normalizeUpcs(upcs: string[]) {
    const normalized = this.unique(upcs.map(upc => upc.trim()).filter(Boolean));
    if (normalized.length === 0) throw new BadRequestException('At least one valid UPC is required');
    if (normalized.some(upc => upc.length > 120)) throw new BadRequestException('UPC values cannot exceed 120 characters');
    return normalized;
  }

  private normalizeShopIds(shopIds: string[]) {
    const normalized = this.unique(shopIds.map(shopId => shopId.trim()).filter(Boolean));
    if (normalized.length === 0) throw new BadRequestException('At least one shop_id is required');
    const invalid = normalized.filter(shopId => !/^57\d{17}$/.test(shopId));
    if (invalid.length > 0) {
      throw new BadRequestException(
        `Invalid DiDi shop_id: ${invalid.slice(0, 5).join(', ')}. Expected 19 digits starting with 57`,
      );
    }
    return normalized;
  }

  private validateEndpointLimits(
    stockEndpoint: string,
    intervalMinutes: number,
    upcCount: number,
    scheduleMode: AutoTurnOffScheduleMode | string,
    executionTimes: string[],
  ) {
    if (scheduleMode === 'interval' && stockEndpoint === 'setStock' && intervalMinutes < 10) {
      throw new BadRequestException('setStock requires an interval of at least 10 minutes per shop');
    }
    if (scheduleMode === 'daily_times' && stockEndpoint === 'setStock') {
      const minutes = executionTimes.map(value => {
        const [hour, minute] = value.split(':').map(Number);
        return hour * 60 + minute;
      }).sort((left, right) => left - right);
      const gaps = minutes.map((value, index) => {
        const next = minutes[(index + 1) % minutes.length] + (index === minutes.length - 1 ? 1440 : 0);
        return next - value;
      });
      if (gaps.some(gap => gap < 10)) {
        throw new BadRequestException('setStock daily execution times must be at least 10 minutes apart');
      }
    }
    if (stockEndpoint === 'setstockSync' && upcCount > 2000) {
      throw new BadRequestException('setstockSync accepts a maximum of 2000 UPCs per rule');
    }
  }

  private normalizeExecutionTimes(values: string[]) {
    const normalized = this.unique(values.map(value => value.trim()).filter(Boolean)).sort();
    if (normalized.length === 0) throw new BadRequestException('At least one daily execution time is required');
    if (normalized.length > 48) throw new BadRequestException('A rule accepts a maximum of 48 daily execution times');
    const invalid = normalized.filter(value => !/^([01]\d|2[0-3]):[0-5]\d$/.test(value));
    if (invalid.length > 0) throw new BadRequestException(`Invalid daily execution time: ${invalid.join(', ')}`);
    return normalized;
  }

  private validateLifetime(startsAt: Date, endsAt: Date | null, active: boolean) {
    if (endsAt && endsAt <= startsAt) {
      throw new BadRequestException('Automatic end date must be later than the start date');
    }
    if (active && endsAt && endsAt <= new Date()) {
      throw new BadRequestException('An active rule cannot have an automatic end date in the past');
    }
  }

  private async removeWaitingJob(queue: Queue, jobId: string) {
    const job = await queue.getJob(jobId);
    if (!job) return;
    const state = await job.getState();
    if (['waiting', 'delayed', 'paused', 'prioritized', 'waiting-children'].includes(state)) {
      await job.remove();
    }
  }

  private coordinatorQueue(country: Country) {
    if (country === Country.CO) return this.colombiaQueue;
    if (country === Country.CR) return this.costaRicaQueue;
    return this.mexicoQueue;
  }

  private coordinatorQueues() {
    return [this.mexicoQueue, this.colombiaQueue, this.costaRicaQueue];
  }

  private async validateBrand(brandId: string, country?: Country) {
    const brand = await this.prisma.brand.findFirst({ where: { id: brandId, deletedAt: null }, select: { id: true, country: true } });
    if (!brand) throw new BadRequestException('Brand not found');
    if (country && brand.country !== country) throw new BadRequestException('Brand country must match the pool country');
  }

  private async validateNoActiveShopConflicts(
    shopIds: string[],
    stockEndpoint: string,
    upcs: string[],
    stockValue: number,
    startsAt: Date,
    endsAt: Date | null,
    excludeRuleId?: string,
  ) {
    if (stockValue > 0) {
      const shutdown = await this.prisma.autoTurnOffRule.findFirst({
        where: {
          active: true, pool: { active: true }, stockValue: 0,
          shopIds: { hasSome: shopIds }, upcs: { hasSome: upcs },
          startsAt: endsAt ? { lt: endsAt } : undefined,
          OR: [{ endsAt: null }, { endsAt: { gt: new Date(Math.max(Date.now(), startsAt.getTime())) } }],
          ...(excludeRuleId ? { id: { not: excludeRuleId } } : {}),
        },
        select: { name: true, shopIds: true, upcs: true },
      });
      if (shutdown) {
        const ids = new Set(shopIds);
        const codes = new Set(upcs);
        throw new BadRequestException(
          `Stock 0 takes priority. Shop ${shutdown.shopIds.find(id => ids.has(id))} and UPC ${shutdown.upcs.find(upc => codes.has(upc))} are protected by "${shutdown.name}".`,
        );
      }
    }
    if (stockEndpoint !== 'setStock') return;
    const activeRules = await this.prisma.autoTurnOffRule.findMany({
      where: {
        active: true,
        stockEndpoint: 'setStock',
        ...(excludeRuleId ? { id: { not: excludeRuleId } } : {}),
      },
      select: { name: true, shopIds: true },
    });
    const targetIds = new Set(shopIds);
    const conflict = activeRules
      .map(rule => ({ rule, shopId: rule.shopIds.find(shopId => targetIds.has(shopId)) }))
      .find(item => item.shopId);
    if (conflict) {
      throw new BadRequestException(
        `Shop ${conflict.shopId} is already targeted by active setStock rule "${conflict.rule.name}". `
        + 'Combine the UPCs or use different stores to respect the DiDi 10-minute Stock API limit.',
      );
    }
  }
}
