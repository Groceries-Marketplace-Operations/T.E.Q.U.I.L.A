import { BAD_CANCELLATIONS, FINISHED_STATUSES, OrderStatus } from '../didi-order-webhooks/order-status';

export const BRAND_CR_INTERVAL_MS = 15 * 60_000;
const STORE_CR_INTERVAL_MS = 10 * 60_000;
const mexicoClock = new Intl.DateTimeFormat('en-GB', {
  timeZone: 'America/Mexico_City', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
});

export function monitoringWindow(now: Date, scope: 'brand' | 'store' = 'brand'): Date | null {
  const parts = mexicoClock.formatToParts(now);
  const hour = Number(parts.find(p => p.type === 'hour')!.value);
  const minute = Number(parts.find(p => p.type === 'minute')!.value);
  // Keep the 03:00 cutoff available for retries through 03:14 CDMX. There
  // is no new store cutoff at 03:10, and both monitors resume at 06:00.
  if (hour >= 3 && hour < 6) {
    if (hour !== 3 || minute >= 15) return null;
    return new Date(Math.floor(now.getTime() / 3_600_000) * 3_600_000);
  }
  const interval = scope === 'store' ? STORE_CR_INTERVAL_MS : BRAND_CR_INTERVAL_MS;
  return new Date(Math.floor(now.getTime() / interval) * interval);
}

export function monitoringMinute(now: Date): Date | null {
  const end = new Date(Math.floor(+now / 60_000) * 60_000);
  const parts = mexicoClock.formatToParts(end);
  const hour = Number(parts.find(p => p.type === 'hour')!.value);
  return hour >= 6 || hour < 3 ? end : null;
}

export function classifyOrder(order: { status: number; createdTime: Date | null; terminalTime: Date | null }): 'completed' | 'cancelled' | 'excluded' | 'unknown' {
  if (FINISHED_STATUSES.has(order.status)) return 'completed';
  if (BAD_CANCELLATIONS.has(order.status)) return 'cancelled';
  return order.status === OrderStatus.CANCEL ? 'unknown' : 'excluded';
}

export function evaluateRate(completed: number, cancelled: number, baseline: number, deviation: number, minimum: number) {
  const total = completed + cancelled;
  const cancelRate = total ? cancelled * 100 / total : null;
  return {
    total,
    completionRate: total < 4 || cancelRate === null ? null : Math.round((100 - cancelRate) * 100) / 100,
    alert: total >= Math.max(4, minimum) && cancelRate !== null && cancelRate - baseline >= deviation - 1e-9,
  };
}
