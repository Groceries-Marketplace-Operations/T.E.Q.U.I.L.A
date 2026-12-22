import { Global, Module } from '@nestjs/common';
import { OperationalLeaseService } from './operational-lease.service';
import { API_DATABASE, JobPrismaService, OpenCrPrismaService, OrderPrismaService, PrismaService } from './prisma.service';

@Global()
@Module({
  providers: [{ provide: API_DATABASE, useExisting: PrismaService }, PrismaService, OperationalLeaseService, OrderPrismaService, OpenCrPrismaService, JobPrismaService],
  exports: [API_DATABASE, PrismaService, OperationalLeaseService, OrderPrismaService, OpenCrPrismaService, JobPrismaService],
})
export class PrismaModule {}
