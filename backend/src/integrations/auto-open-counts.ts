import type { AutoOpenBrandExecution } from '@prisma/client';
import type { PrismaService } from '../prisma/prisma.service';

type OutcomeCount = { outcome: string; _count: { _all: number } };

// Counters are a cache. Never make a second remote write to correct them.
export function openingCounts(total: number, rows: OutcomeCount[]) {
  const entries = new Map(rows.map(row => [row.outcome, row._count._all]));
  const count = (name: string) => entries.get(name) ?? 0;
  const observed = rows.reduce((sum, r) => sum + r._count._all, 0);
  const shopsSkippedEmergency = count('emergency');
  const shopsSkippedCrClosure = count('cr');
  const shopsProcessed = observed - shopsSkippedEmergency - shopsSkippedCrClosure - count('configuration');
  const missing = Math.max(0, total - observed);
  return {
    totalShops: Math.max(total, observed), shopsProcessed, shopsWouldOpen: shopsProcessed,
    shopsOpened: count('opened'), shopsPendingVerification: count('pending'),
    shopsSkippedEmergency, shopsSkippedCrClosure,
    shopsFailed: count('failed') + count('closed') + count('configuration'),
    // Missing evidence cannot be promoted to a confirmed opening.
    shopsUnverified: count('unverified') + missing,
  };
}

// Only terminal brands are reconciled. Compare updatedAt so a live verifier's
// newer checkpoint wins if it finished a batch during the aggregation.
export async function refreshOpeningCounts(prisma: PrismaService, runs: AutoOpenBrandExecution[]) {
  const grouped = await prisma.autoOpenShopResult.groupBy({
    by: ['brandRunId', 'outcome'],
    where: { brandRunId: { in: runs.map(run => run.id) } },
    _count: { _all: true },
  });
  const byRun = new Map<string, OutcomeCount[]>();
  for (const row of grouped) {
    const rows = byRun.get(row.brandRunId) ?? [];
    rows.push(row);
    byRun.set(row.brandRunId, rows);
  }
  for (const run of runs) {
    const metrics = openingCounts(run.totalShops, byRun.get(run.id) ?? []);
    if ((Object.keys(metrics) as Array<keyof typeof metrics>).every(key => metrics[key] === (run[key] ?? 0))) continue;
    const issues = metrics.shopsFailed + metrics.shopsUnverified;
    const status = run.status === 'done' || run.status === 'partial_success'
      ? issues ? 'partial_success' : 'done'
      : run.status;
    const errorMessage = status === 'done' ? null : status === 'partial_success'
      ? metrics.shopsFailed + ' failed, ' + metrics.shopsUnverified + ' unverified' : run.errorMessage;
    const data = { ...metrics, status, errorMessage } as const;
    const repaired = await prisma.autoOpenBrandExecution.updateMany({
      where: { id: run.id, executionId: run.executionId, status: run.status, updatedAt: run.updatedAt },
      data,
    });
    if (!repaired.count) return false;
    Object.assign(run, data);
  }
  return true;
}
