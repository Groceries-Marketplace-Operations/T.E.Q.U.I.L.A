import { Injectable, OnModuleInit, OnModuleDestroy } from '@nestjs/common';
import { Prisma, PrismaClient } from '@prisma/client';
import { PoolRole, poolUrl, pools, retryPoolWait, yieldToOrders } from './pool-control';

export function workloadMiddleware(role: PoolRole): Prisma.Middleware {
  return async (params, next) => {
    const execute = () => pools[role].measure(() => next(params));
    // Never wait or replay one statement of a batch or interactive transaction.
    if (params.runInTransaction) return execute();
    const read = params.action.startsWith('find') || params.action === 'count'
      || params.action === 'aggregate' || params.action === 'groupBy';
    if ((role === 'jobs' && params.action.startsWith('find')) || (role === 'sftp' && read)) {
      await yieldToOrders();
    }
    if (role !== 'sftp') return execute();

    // P2024 occurs before SQL starts. Retry only the standalone database
    // operation, never a whole job, SFTP operation or request to DiDi.
    const checkpoint = params.model?.startsWith('SftpApi') && (
      params.action === 'update' || params.action === 'updateMany' ||
      (params.action === 'createMany' && params.args?.skipDuplicates === true)
    );
    return read || checkpoint ? retryPoolWait(execute) : execute();
  };
}

class WorkloadClient
  extends PrismaClient
  implements OnModuleInit, OnModuleDestroy
{
  constructor(role: PoolRole) {
    const url = process.env.DATABASE_URL;
    super(url ? { datasources: { db: { url: poolUrl(url, role) } } } : {});
    this.$use(workloadMiddleware(role));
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

@Injectable()
export class SftpApiPrismaService extends WorkloadClient {
  constructor() { super('sftp'); }
}

export const API_DATABASE = Symbol('API_DATABASE');
export const useJobsPool = { provide: PrismaService, useExisting: JobPrismaService };
export const useSftpApiPool = { provide: PrismaService, useClass: SftpApiPrismaService };
