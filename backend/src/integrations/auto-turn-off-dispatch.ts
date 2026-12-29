import type { AutoTurnOffRule } from '@prisma/client';
import type { Queue } from 'bullmq';
import { urgentStockRun } from './auto-turn-off-api.util';
import { STOCK_REQUEST_COOLDOWN_MS } from './auto-turn-off-stock-limiter';

type DispatchRule = Pick<AutoTurnOffRule,
  'id' | 'brandId' | 'configVersion' | 'scheduleMode' | 'stockEndpoint' | 'stockValue' | 'nextRunAt' | 'endsAt'>;

const RELEASE_SIZE = 20;
const BULK_SIZE = 100;
const MINUTE = 60_000;

// The coordinator still starts at the configured time. Pace only large
// recurring runs, leaving space before the next slot, expiry and the
// 15-minute stale-execution watchdog. Redis owns the delay, not a worker.
export function stockReleaseWindow(
  rule: DispatchRule, trigger: string, count: number, now: number, startedAt?: Date | null,
) {
  if (trigger !== 'scheduled' || rule.scheduleMode !== 'interval' || count < BULK_SIZE) return 0;
  const cooldown = rule.stockEndpoint === 'setStock' ? 10 * MINUTE : STOCK_REQUEST_COOLDOWN_MS;
  const latest = Math.min(
    // Locally mapped and later resolved stores share one budget per run.
    Math.min(now, startedAt?.getTime() ?? now) + 8 * MINUTE,
    rule.nextRunAt.getTime() - cooldown,
    rule.endsAt ? rule.endsAt.getTime() - STOCK_REQUEST_COOLDOWN_MS : Infinity,
  );
  // Up to four seconds between groups. Use the same absolute start for
  // every addBulk call so time in Redis never extends the release window.
  return Math.max(0, Math.min(latest - now, Math.ceil(count / RELEASE_SIZE) * 4_000));
}

export async function enqueueStockShops(
  queue: Pick<Queue, 'addBulk'>,
  shops: ReadonlyArray<{ id: string }>,
  rule: DispatchRule,
  trigger: string,
  startedAt?: Date | null,
) {
  const timestamp = Date.now();
  const windowMs = stockReleaseWindow(rule, trigger, shops.length, timestamp, startedAt);
  const groups = Math.ceil(shops.length / RELEASE_SIZE);
  // Spread different rules within a release slot using their stable UUID.
  const phase = (parseInt(rule.id.slice(0, 8), 16) || 0) / 0x1_0000_0000;
  const lifo = urgentStockRun(trigger, rule.stockValue);
  for (let offset = 0; offset < shops.length; offset += BULK_SIZE) {
    await queue.addBulk(shops.slice(offset, offset + BULK_SIZE).map((shop, index) => {
      const group = Math.floor((offset + index) / RELEASE_SIZE);
      const delay = Math.floor(windowMs * (group + phase) / groups);
      return {
        name: 'turn-off-shop-items',
        data: {
          shopExecutionId: shop.id, phase: 'local' as const,
          queuedBrandId: rule.brandId, queuedVersion: rule.configVersion,
        },
        opts: {
          jobId: `${shop.id}-local`,
          ...(delay > 0 ? { timestamp, delay } : {}),
          lifo,
          attempts: 1,
          removeOnComplete: 1000,
          removeOnFail: 1000,
        },
      };
    }));
  }
  return windowMs;
}
