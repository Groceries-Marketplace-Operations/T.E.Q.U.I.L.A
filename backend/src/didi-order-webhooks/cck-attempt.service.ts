import { BadRequestException, Inject, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Cron } from '@nestjs/schedule';
import { Prisma } from '@prisma/client';
import { API_DATABASE, PrismaService } from '../prisma/prisma.service';
import { displayCckBody } from './cck-codec';
import { confirmedAuditIds, purgeExcludedCckAttempts } from './cck-retention';
import type { CckAttemptQueryDto } from './dto/cck-attempt-query.dto';

export const CCK_RETENTION_HOURS = 12;
export const CCK_BUDGET_BYTES = 256 * 1024 * 1024;
const cutoff = () => new Date(Date.now() - CCK_RETENTION_HOURS * 3_600_000);

// No encrypted bodies leave the detail read. Lists never fetch or decrypt them.
const metadata = {
  id: true, deliveryId: true, attempt: true, orderId: true, eventType: true, hostname: true,
  sentAt: true, finishedAt: true, httpStatus: true, durationMs: true, errorMessage: true,
  responseTruncated: true, responseBytes: true, responseContentType: true, responseEncoding: true,
} satisfies Prisma.CckWebhookAttemptSelect;

function resultWhere(result: CckAttemptQueryDto['result']): Prisma.CckWebhookAttemptWhereInput {
  switch (result) {
    case 'sent': return { finishedAt: null };
    case 'success': return { httpStatus: { gte: 200, lt: 300 } };
    case 'http_error': return { OR: [{ httpStatus: { lt: 200 } }, { httpStatus: { gte: 300 } }] };
    case 'no_response': return { finishedAt: { not: null }, httpStatus: null };
    default: return {};
  }
}

// Mask authentication material in the view without parsing 64-bit order IDs as numbers.
export function maskCckSecrets(text: string) {
  return text
    .replace(/("(?:auth[_-]?token|access[_-]?token|refresh[_-]?token|token|api[_-]?key|app[_-]?secret|secret|password|authorization|cookie|signature|sign)"\s*:\s*)"(?:\\.|[^"\\])*(?:"|\\?$)/gi, '$1"[REDACTED]"')
    .replace(/((?:auth_token|access_token|app_secret|refresh_token|api_key|password)=)[^&\s"']+/gi, '$1[REDACTED]')
    .replace(/\bBearer [A-Za-z0-9_.~+/=-]+/gi, 'Bearer [REDACTED]');
}

@Injectable()
export class CckAttemptService {
  private readonly logger = new Logger(CckAttemptService.name);
  private cleaning = false;

  constructor(
    @Inject(API_DATABASE) private readonly db: PrismaService,
    private readonly config: ConfigService,
  ) {}

  async list(query: CckAttemptQueryDto) {
    const { page = 1, limit = 25 } = query;
    if (page * limit > 2_147_483_647) throw new BadRequestException('Invalid page');
    const where: Prisma.CckWebhookAttemptWhereInput = {
      id: { notIn: await confirmedAuditIds(this.db) },
      sentAt: { gte: cutoff() }, ...resultWhere(query.result),
      ...(query.orderId?.trim() && { orderId: query.orderId.trim() }),
      ...(query.eventType?.trim() && { eventType: query.eventType.trim() }),
    };
    const [total, data, size] = await this.db.$transaction([
      this.db.cckWebhookAttempt.count({ where }),
      this.db.cckWebhookAttempt.findMany({
        where, select: metadata, orderBy: [{ sentAt: 'desc' }, { id: 'desc' }],
        take: limit, skip: (page - 1) * limit,
      }),
      // Physical allocation includes indexes, TOAST and reusable space.
      this.db.$queryRaw<{ bytes: number }[]>(Prisma.sql`
        SELECT (pg_total_relation_size('cck_webhook_attempt')
              + pg_total_relation_size('cck_store_confirmation'))::float8 AS bytes
      `),
    ]);
    return { data, total, page, limit, retentionHours: CCK_RETENTION_HOURS, allocatedBytes: size[0].bytes };
  }

  async detail(id: string) {
    const row = await this.db.cckWebhookAttempt.findFirst({
      where: { id: { equals: id, notIn: await confirmedAuditIds(this.db) }, sentAt: { gte: cutoff() } },
      select: { ...metadata, requestEncrypted: true, responseEncrypted: true },
    });
    if (!row) throw new NotFoundException('CCK attempt unavailable');
    const { requestEncrypted, responseEncrypted, ...summary } = row;
    const key = this.config.getOrThrow<string>('APP_SECRET_ENCRYPTION_KEY');
    const read = async (encoded: string | null, encoding?: string | null) => {
      if (!encoded) return { body: null, error: null };
      try {
        return { body: maskCckSecrets(await displayCckBody(encoded, key, encoding)), error: null };
      } catch {
        return { body: null, error: 'unreadable' };
      }
    };
    const request = await read(requestEncrypted);
    const response = await read(responseEncrypted, row.responseEncoding);
    return {
      ...summary, requestBody: request.body, responseBody: response.body,
      requestError: request.error, responseError: response.error,
    };
  }

  // This table alone has a short TTL. Older entries are hidden immediately, even
  // between sweeps. pg_column_size reads TOAST sizes without loading the bodies.
  @Cron('0 * * * * *', { disabled: process.env.SCHEDULED_JOBS_ENABLED === 'false' })
  async prune() {
    if (this.cleaning) return;
    this.cleaning = true;
    try {
      const expiredBefore = cutoff();
      await this.db.$executeRaw(purgeExcludedCckAttempts);
      await this.db.$executeRaw(Prisma.sql`
        DELETE FROM cck_webhook_attempt
        WHERE id IN (
          SELECT id FROM cck_webhook_attempt WHERE sent_at < ${expiredBefore}
          ORDER BY sent_at, id LIMIT 2000
        )
      `);
      // A burst of large messages can exhaust the disk even inside 12 hours.
      // Allow 512 B per row for metadata and another 20% for pages, indexes and TOAST.
      const evicted = await this.db.$executeRaw(Prisma.sql`
        WITH sizes AS (
          SELECT id, sent_at, sum(512::bigint + (pg_column_size(request_encrypted)::bigint
            + coalesce(pg_column_size(response_encrypted), 0)) * 6 / 5)
            OVER (ORDER BY sent_at DESC, id DESC ROWS UNBOUNDED PRECEDING) AS bytes
          FROM cck_webhook_attempt WHERE sent_at >= ${expiredBefore}
        )
        DELETE FROM cck_webhook_attempt WHERE id IN (
          SELECT id FROM sizes WHERE bytes > ${CCK_BUDGET_BYTES} ORDER BY sent_at, id LIMIT 2000
        )
      `);
      if (evicted) this.logger.warn('CCK storage budget reached. Oldest attempts removed: ' + evicted);
    } catch {
      this.logger.warn('CCK log retention sweep failed. Will retry on next schedule.');
    } finally {
      this.cleaning = false;
    }
  }
}
