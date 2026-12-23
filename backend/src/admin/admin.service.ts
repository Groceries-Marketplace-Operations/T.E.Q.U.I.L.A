import { Injectable } from '@nestjs/common';
import { InjectQueue } from '@nestjs/bullmq';
import { Queue } from 'bullmq';
import { ExecutionType, Prisma, StepStatus } from '@prisma/client';
import { pools, roles, deprioritizeJobs } from '../prisma/pool-control';
import { PrismaService } from '../prisma/prisma.service';

@Injectable()
export class AdminService {
  constructor(
    private prisma: PrismaService,
    @InjectQueue('handlers') private handlersQueue: Queue,
    @InjectQueue('forced-open') private forcedOpenQueue: Queue,
  ) {}

  async connectionPools() {
    // Only aggregate counters for this deployment. No SQL, IPs, credentials or order data.
    const rows = await this.prisma.$queryRaw<{ name: string; total: number; busy: number; waiting: number; age: number }[]>`
      SELECT application_name AS name, count(*)::int AS total,
        count(*) FILTER (WHERE state <> 'idle' AND pid <> pg_backend_pid())::int AS busy,
        count(*) FILTER (WHERE wait_event_type = 'Lock')::int AS waiting,
        COALESCE(MAX(EXTRACT(epoch FROM now()-xact_start)*1000)
          FILTER (WHERE pid <> pg_backend_pid()),0)::float8 AS age
      FROM pg_stat_activity
      WHERE datname = current_database() AND application_name IN
        (${Prisma.join(roles.map(role => 'tequila-' + role))})
      GROUP BY application_name`;
    return {
      checkedAt: new Date(), throttled: deprioritizeJobs(),
      pools: roles.map(role => {
        const row = rows.find(r => r.name === 'tequila-' + role);
        return { ...pools[role].snapshot(), connected: row?.total ?? 0, busy: row?.busy ?? 0,
          locked: row?.waiting ?? 0, oldestMs: row?.age ?? 0 };
      }),
    };
  }

  async getQueueStatus() {
    const [handlersCounts, forcedOpenCounts, handlersFailed, forcedOpenFailed] = await Promise.all([
      this.handlersQueue.getJobCounts(),
      this.forcedOpenQueue.getJobCounts(),
      this.handlersQueue.getFailed(0, 10),
      this.forcedOpenQueue.getFailed(0, 5),
    ]);

    return {
      queues: {
        handlers: {
          counts: handlersCounts,
          recentFailed: handlersFailed.map((j) => ({
            id: j.id,
            name: j.name,
            failedReason: j.failedReason,
            data: j.data,
            timestamp: j.timestamp,
            attemptsMade: j.attemptsMade,
          })),
        },
        forcedOpen: {
          counts: forcedOpenCounts,
          recentFailed: forcedOpenFailed.map((j) => ({
            id: j.id,
            name: j.name,
            failedReason: j.failedReason,
            data: j.data,
            timestamp: j.timestamp,
            attemptsMade: j.attemptsMade,
          })),
        },
      },
    };
  }

  async getHandlerLogs(page: number, limit: number, status?: string) {
    const where = {
      stepDefinition: { executionType: ExecutionType.automatic },
      ...(status ? { status: status as StepStatus } : {}),
    };
    const skip = (page - 1) * limit;

    const [data, total] = await Promise.all([
      this.prisma.stepInstance.findMany({
        where,
        orderBy: { updatedAt: 'desc' },
        skip,
        take: limit,
        select: {
          id: true,
          status: true,
          note: true,
          result: true,
          failureReason: true,
          startedAt: true,
          completedAt: true,
          createdAt: true,
          updatedAt: true,
          stepDefinition: {
            select: {
              name: true,
              handler: { select: { id: true, name: true } },
              taskType: { select: { id: true, name: true } },
            },
          },
          task: {
            select: {
              id: true,
              brand: { select: { id: true, brandName: true, country: true } },
            },
          },
        },
      }),
      this.prisma.stepInstance.count({ where }),
    ]);

    return { data, total, page, limit };
  }
}
