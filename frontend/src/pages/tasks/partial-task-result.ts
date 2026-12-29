import type { StepInstance } from '../../types';

const hoursHandlers = new Set(['schedule_update_business_hours', 'schedule_update_permanent', 'schedule_update_dates']);
const count = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;

export function partialTaskResult(step: StepInstance, taskName?: string) {
  if (step.stepDefinition?.executionType !== 'automatic') return null;
  const handler = step.stepDefinition.handler?.name;
  // A retryable batch where every store failed is marked failed, but still
  // retains the row and uncertainty details needed before a manual retry.
  if (step.status !== 'done' && !(step.status === 'failed' && handler === 'schedule_update_business_hours')) return null;
  const data = step.result;
  if (!data || typeof data !== 'object' || Array.isArray(data)) return null;
  const result = data as Record<string, unknown>;
  if (result.simulation === true) return null;
  // Older detail responses lack the handler name. Stock and menu updates can
  // also return failedShops, so never infer the task type from that array alone.
  const hours = handler ? hoursHandlers.has(handler) :
    /^(?:🧪\s*)?(?:(?:permanent|specific days) )?business hours update$/i.test(taskName?.trim() ?? '');
  if (hours && count(result.total) && count(result.failed) && result.failed > 0 && result.failed <= result.total
      && (result.partial === true || Array.isArray(result.failedShops))) {
    const failed = Array.isArray(result.failedShops) ? result.failedShops : [];
    const rows = new Set<number>();
    const uncertainRows = new Set<number>();
    for (const entry of failed) {
      if (!Array.isArray(entry?.rows)) continue;
      for (const row of entry.rows) {
        if (!count(row) || row === 0) continue;
        rows.add(row);
        if (entry.uncertain === true) uncertainRows.add(row);
      }
    }
    return {
      kind: 'hours' as const, total: result.total, failed: result.failed,
      uncertain: count(result.uncertain) ? result.uncertain : failed.filter(f => f?.uncertain === true).length,
      rows: [...rows].sort((a, b) => a - b), uncertainRows: [...uncertainRows].sort((a, b) => a - b),
    };
  }

  if (handler && handler !== 'export_shop_list') return null;
  if (typeof result.fileKey !== 'string' || !result.fileKey || !count(result.storedShops) || !count(result.unverified))
    return null;
  const syncFailed = result.syncFailed === true || (count(result.totalShops) && result.storedShops < result.totalShops);
  if (result.partial !== true && !syncFailed && result.unverified === 0) return null;
  return {
    kind: 'export' as const, unverified: result.unverified, stored: result.storedShops, syncFailed,
    exported: count(result.totalShops) ? result.totalShops : undefined,
  };
}
