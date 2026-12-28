export interface StoreFreshness {
  verified: number;
  stale: number;
  pending: number;
  lastFull: string | null;
}

export interface StoreCheck {
  shopId: string;
  appShopId: string;
  name: string | null;
  checkedAt: string | null;
  confirmedAt: string | null;
  reason: string | null;
}

export type StoreCheckState = 'verified' | 'stale' | 'pending';
export const CHECK_PAGE_SIZE = 50;

export function poolFreshness(brands: { freshness?: StoreFreshness; _count: { shops: number } }[]) {
  if (!brands.length) return null;
  const sum = { verified: 0, stale: 0, pending: 0 };
  for (const { freshness, _count } of brands) {
    // Brands without local stores have no row in the summary. Do not let a
    // missing or out-of-date summary for a populated brand undercount a pool.
    if (!_count.shops) continue;
    if (!freshness || freshness.verified + freshness.stale + freshness.pending !== _count.shops) return null;
    sum.verified += freshness.verified;
    sum.stale += freshness.stale;
    sum.pending += freshness.pending;
  }
  return sum;
}

export function checkState(row: StoreCheck, asOf: number): StoreCheckState {
  const time = row.confirmedAt ? Date.parse(row.confirmedAt) : NaN;
  if (!Number.isFinite(time)) return 'pending';
  // Match StoreFreshnessService.summary: an old confirmation is always stale,
  // even when the last attempt also failed.
  if (asOf - time > 86_400_000) return 'stale';
  return row.reason === 'confirmed' ? 'verified' : 'pending';
}

const normalize = (text: string) => text.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().trim();

export function indexChecks(rows: StoreCheck[], asOf: number) {
  const counts = { verified: 0, pending: 0, stale: 0 };
  const entries = rows.map(row => {
    const state = checkState(row, asOf);
    counts[state]++;
    return { row, state, key: normalize(`${row.shopId} ${row.appShopId} ${row.name ?? ''}`) };
  });
  return { entries, counts };
}

export function checkPage(entries: ReturnType<typeof indexChecks>['entries'], text: string,
  filter: StoreCheckState | 'all', page: number) {
  const query = normalize(text);
  const filtered = entries.filter(e => (filter === 'all' || filter === e.state) && e.key.includes(query));
  const pages = Math.max(1, Math.ceil(filtered.length / CHECK_PAGE_SIZE));
  const current = Math.min(pages, Math.max(1, page));
  const offset = (current - 1) * CHECK_PAGE_SIZE;
  return { rows: filtered.slice(offset, offset + CHECK_PAGE_SIZE), count: filtered.length, pages, current, offset };
}

export interface StoreFetchCounts {
  detailFailures?: number;
  authorizationFailures?: number;
  conflicts?: number;
  missingLocal?: number;
  recovered?: number;
  rateLimited?: number;
  unverified?: number;
  otherBrands?: number;
}

export interface FetchLog extends StoreFetchCounts {
  brandId: string;
  brandName: string;
  success: boolean;
  shops: number;
  items: number;
  error?: string;
}

export interface FetchExecution {
  id: string;
  status: string;
  trigger: string;
  totalBrands: number;
  brandsSucceeded: number;
  totalShops: number;
  totalItems: number;
  progressPercent: number;
  currentBrand?: string;
  errorMessage?: string;
  createdAt: string;
  finishedAt?: string;
  logs?: { brands?: FetchLog[] } | null;
}

export function needsVerification(counts: StoreFetchCounts) {
  return Boolean(counts.missingLocal || counts.detailFailures || counts.unverified || counts.authorizationFailures || counts.conflicts);
}

// Only return keys for fixed labels. Legacy execution messages can contain remote responses.
export function fetchIssue(message?: string) {
  if (/stopped manually/i.test(message ?? '')) return 'stopped';
  if (/emergency|emergencia/i.test(message ?? '')) return 'emergency';
  if (/conflicting store identifiers|synchronize shop mappings/i.test(message ?? '')) return 'checkIds';
  if (/invalid store directory/i.test(message ?? '')) return 'directory';
  if (/linked application|link changed/i.test(message ?? '')) return 'stale';
  if (/\b(?:10101|401|403)\b|authori[zs]ation/i.test(message ?? '')) return 'authorization';
  if (/\b(?:10005|429)\b|rate limit/i.test(message ?? '')) return 'throttled';
  if (/timed?\s*out|timeout/i.test(message ?? '')) return 'timeout';
  if (/shop detail\(s\) failed/i.test(message ?? '')) return 'details';
  return 'incomplete';
}

function issueIn(log: FetchLog) {
  return !log.success || Boolean(log.error) || needsVerification(log);
}

function reviewExecution(latest?: FetchExecution) {
  const logs = Array.isArray(latest?.logs?.brands) ? latest.logs.brands : [];
  const issues = logs.filter(issueIn);
  const notices = logs.filter(log => !issueIn(log) && (log.recovered || log.rateLimited));
  const warning = !!latest && (['failed', 'partial_success', 'cancelled'].includes(latest.status)
    || issues.length > 0 || (latest.status === 'done' && latest.totalBrands > latest.brandsSucceeded));
  // Historically brandsSucceeded included partial brands. Prefer observed,
  // fully verified rows when the execution has per-brand logs.
  const verifiedBrands = logs.length ? logs.length - issues.length : latest?.brandsSucceeded;
  return { issues, notices, warning, verifiedBrands };
}

export function reviewStores(executions: FetchExecution[]) {
  // lastRunAt is the scheduler's claim, not a successful update. Manual brand
  // executions cannot establish country-wide freshness.
  const countryRuns = executions.filter(run => ['scheduled', 'manual', 'manual_pool'].includes(run.trigger)
    && run.finishedAt && Number.isFinite(Date.parse(run.finishedAt)));
  const complete = countryRuns.find(run =>
    run.status === 'done'
    && run.totalBrands > 0 && run.totalBrands === run.brandsSucceeded
    && !(Array.isArray(run.logs?.brands) && run.logs.brands.some(issueIn)));
  // A single-brand retry or an in-progress job must not hide the last country result.
  const previous = countryRuns[0] !== executions[0] ? countryRuns[0] : undefined;
  const priorReport = previous && reviewExecution(previous);
  const priorCountry = previous && priorReport?.warning ? { run: previous, ...priorReport } : undefined;
  return { complete, priorCountry, ...reviewExecution(executions[0]) };
}
