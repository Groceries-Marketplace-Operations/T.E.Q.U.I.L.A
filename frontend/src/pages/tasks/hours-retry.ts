import type { Task } from '../../types';

// The server determines the exact retry scope, including permissions and newer requests.
// Never offer a retry from a raw failure count or a stale rate-limit note.
export function hoursRetryState(task: Task, readAt: number) {
  const retry = task.hoursRetry;
  if (!retry || !Number.isSafeInteger(retry.pending) || retry.pending < 1 ||
      !Number.isSafeInteger(retry.total) || retry.pending > retry.total) return null;
  const final = task.status === 'done' || task.status === 'failed';
  const shops = new Set((retry.shopIds ?? []).filter(id => typeof id === 'string' && /^\d+$/.test(id)));
  let notBefore = 0;
  if (final) {
    for (const step of task.stepInstances ?? []) {
      const failed = (step.result as { failedShops?: unknown } | null)?.failedShops;
      if (!Array.isArray(failed)) continue;
      for (const failure of failed) {
        if (!shops.has(failure?.shopId) || typeof failure?.notBefore !== 'string') continue;
        const at = Date.parse(failure.notBefore);
        if (at > readAt && at > notBefore) notBefore = at;
      }
    }
  }
  const next = retry.nextRetryAt && Date.parse(retry.nextRetryAt);
  const scheduled = typeof next === 'number' && Number.isFinite(next) ? next : null;
  return {
    pending: retry.pending,
    total: retry.total,
    shopIds: [...shops],
    round: retry.round,
    phase: final ? 'review' : scheduled ? 'waiting' : 'running',
    next: final ? notBefore || null : scheduled,
    canRetry: final && retry.canRetry === true && !notBefore && !retry.nextRetryAt,
  } as const;
}

export type HoursRetryState = NonNullable<ReturnType<typeof hoursRetryState>>;

export function hoursRetryTime(value: number, locale: string) {
  return new Intl.DateTimeFormat(locale, {
    month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit', second: '2-digit', timeZoneName: 'short',
  }).format(value);
}
