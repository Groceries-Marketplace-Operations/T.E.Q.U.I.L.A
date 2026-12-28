import { Injectable, Logger } from '@nestjs/common';
import { Cron, CronExpression } from '@nestjs/schedule';
import { JobPrismaService } from '../prisma/prisma.service';
import { AutoFetchService } from './auto-fetch.service';

@Injectable()
export class AutoFetchScheduler {
  private readonly logger = new Logger(AutoFetchScheduler.name);
  private ticking = false;

  constructor(
    private readonly prisma: JobPrismaService,
    private readonly fetches: AutoFetchService,
  ) {}

  @Cron(CronExpression.EVERY_MINUTE)
  async scheduleDuePools() {
    if (this.ticking) return;
    this.ticking = true;
    try {
      const now = new Date();
      if (now.getUTCMinutes() % 5 === 0) await this.fetches.reconcileOrphanedExecutions();
      const pools = await this.prisma.autoFetchPool.findMany({
        where: { active: true, nextRunAt: { lte: now } },
        orderBy: { nextRunAt: 'asc' },
        select: { id: true, kind: true, country: true, nextRunAt: true },
      });
      for (const pool of pools) {
        try {
          const queued = await this.fetches.runScheduled(pool.id, pool.nextRunAt);
          if (queued) this.logger.log(`Queued ${pool.kind} catalog fetch for ${pool.country}`);
        } catch {
          this.logger.warn(`Could not confirm ${pool.kind} fetch for ${pool.country}; schedule will be checked again`);
        }
      }
    } finally {
      this.ticking = false;
    }
  }

  @Cron(CronExpression.EVERY_DAY_AT_MIDNIGHT)
  async cleanup() {
    const cutoff = new Date(Date.now() - 30 * 24 * 60 * 60_000);
    await this.prisma.autoFetchExecution.deleteMany({
      where: {
        status: { in: ['done', 'partial_success', 'failed', 'cancelled'] },
        finishedAt: { lt: cutoff },
      },
    });
  }
}
