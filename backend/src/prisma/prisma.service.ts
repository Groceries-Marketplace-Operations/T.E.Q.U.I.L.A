import { Injectable, OnModuleInit, OnModuleDestroy } from '@nestjs/common';
import { PrismaClient } from '@prisma/client';
import { PoolRole, poolUrl, pools, yieldToOrders } from './pool-control';

class WorkloadClient
  extends PrismaClient
  implements OnModuleInit, OnModuleDestroy
{
  constructor(role: PoolRole) {
    const url = process.env.DATABASE_URL;
    super(url ? { datasources: { db: { url: poolUrl(url, role) } } } : {});
    this.$use(async (params, next) => {
      // Don't sleep while holding a transaction, including an interactive transaction.
      if (role === 'jobs' && !params.runInTransaction && params.action.startsWith('find')) {
        await yieldToOrders();
      }
      return pools[role].measure(() => next(params));
    });
  }

  async onModuleInit() {
    await this.$connect();
  }

  async onModuleDestroy() {
    await this.$disconnect();
  }
}

@Injectable()
export class PrismaService extends WorkloadClient {
  constructor() { super('api'); }
}

@Injectable()
export class OrderPrismaService extends WorkloadClient {
  constructor() { super('orders'); }
}

@Injectable()
export class OpenCrPrismaService extends WorkloadClient {
  constructor() { super('open'); }
}

@Injectable()
export class JobPrismaService extends WorkloadClient {
  constructor() { super('jobs'); }
}

export const API_DATABASE = Symbol('API_DATABASE');
export const useJobsPool = { provide: PrismaService, useExisting: JobPrismaService };
