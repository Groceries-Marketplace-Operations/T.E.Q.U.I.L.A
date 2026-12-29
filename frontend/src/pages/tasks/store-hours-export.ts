import type { StepDefinition, StepInstance } from '../../types';

export function exportsStoreHours(step?: StepDefinition) {
  return step?.executionType === 'automatic' && step.handler?.name === 'export_shop_list';
}

const validCount = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;

// Older files share the same handler, but contain only the stores sheet.
export function storeHoursExport(step: StepInstance) {
  if (step.status !== 'done' || !exportsStoreHours(step.stepDefinition)) return null;
  const result = step.result as { fileKey?: unknown; simulation?: unknown; specialHours?: Record<string, unknown> } | null;
  if (result?.simulation === true || typeof result?.fileKey !== 'string' || !result.fileKey || !result.specialHours) return null;
  const { dates, closedDates, withDates, empty, unavailable, needsReview } = result.specialHours;
  if (!validCount(dates) || !validCount(closedDates) || closedDates > dates || !validCount(withDates) ||
      !validCount(empty) || !validCount(unavailable) || !validCount(needsReview)) return null;
  return { dates, closedDates, withDates, empty, unavailable, needsReview };
}
