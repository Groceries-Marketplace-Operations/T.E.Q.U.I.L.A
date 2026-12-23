import { Injectable, Logger } from '@nestjs/common';
import { monitorKey, Reading, StoreMonitorReadings } from './store-monitor-readings';
import { Type } from 'class-transformer';
import { IsIn, IsInt, IsOptional, IsString, Max, MaxLength, Min } from 'class-validator';
import { PrismaService } from '../prisma/prisma.service';
import { storeEmergencyLiveWhere } from './store-emergency-status';
import { activeCrClosureWhere } from './store-cr.util';

const states = ['open', 'closed', 'protected', 'unknown'] as const;
type State = typeof states[number];
const pageSize = 25;
const HOUR = 3_600_000;
const CACHE_MS = 55_000;

export class StoreMonitorQuery {
  @IsOptional() @IsIn(['MX', 'CO', 'CR']) country?: string;
  @IsOptional() @IsString() @MaxLength(100) brandId?: string;
  @IsOptional() @IsString() @MaxLength(200) city?: string;
  @IsOptional() @IsString() @MaxLength(120) search?: string;
  @IsOptional() @IsIn(states) state?: State;
  @IsOptional() @IsIn(['brand', 'city']) group?: 'brand' | 'city';
  @Type(() => Number) @IsIn([1, 3, 6, 12, 24]) hours = 6;
  @Type(() => Number) @IsInt() @Min(1) @Max(100_000) page = 1;
}

interface Observation {
  id: string;
  applicationId: string | null;
  source?: 'monitor' | 'auto_open' | null;
  brandKey: string;
  brandId: string;
  brandName: string;
  country: string;
  shopId: string;
  appShopId: string;
  city: string | null;
  name: string | null;
  live: boolean;
  poolName: string | null;
  outcome: string | null;
  reason: string | null;
  code: string | null;
  recordedAt: Date | null;
}

type Store = Observation & { protection: 'cr' | 'emergency' | null; search: string };
type Snapshot = { asOf: Date; stores: Store[] };

function normalize(value: string) {
  return value.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().trim();
}

function totals() {
  return { total: 0, open: 0, closed: 0, protected: 0, unknown: 0 };
}

function classify(row: Store, cutoff: number): { state: State; reason: string } {
  // A current block supersedes an earlier reading without claiming a verified closure.
  if (row.protection) return { state: 'protected', reason: row.protection };
  if (!row.recordedAt) return { state: 'unknown', reason: row.live ? 'missing' : 'inactive' };
  if (row.recordedAt.getTime() < cutoff) return { state: 'unknown', reason: 'stale' };
  if (row.outcome === 'opened' && row.reason === 'biz_open') return { state: 'open', reason: row.reason };
  if (row.outcome === 'closed' && row.reason === 'biz_closed') return { state: 'closed', reason: row.reason };
  // Operations treats an explicit refusal to open as closed. Keep it separate
  // from a read of biz_status. HTTP errors, throttling, and missing authorization
  // provide no store decision, even if the write step recorded a failure.
  if (row.outcome === 'failed' && row.reason === 'request' && row.code
    && /^-?[1-9]\d*$/.test(row.code) && row.code !== '10005' && row.code !== '10101') {
    return { state: 'closed', reason: 'opening_rejected' };
  }
  if (row.outcome === 'cr' || row.outcome === 'emergency') return { state: 'unknown', reason: 'previous_' + row.outcome };
  if (row.outcome === 'pending') return { state: 'unknown', reason: 'pending' };
  const reason = row.reason && !['biz_open', 'biz_closed'].includes(row.reason) ? row.reason : 'unverified';
  return { state: 'unknown', reason };
}

function applyReading(row: Observation, reading?: Reading) {
  row.source = row.recordedAt ? 'auto_open' : null;
  if (!reading) return;
  // Preserve an actual newer observation or an explicit refusal. A pending write,
  // technical error or skipped opening supplies no evidence of a changed status.
  const direct = reading.reason === 'biz_open' || reading.reason === 'biz_closed';
  if (row.recordedAt && row.recordedAt.getTime() >= reading.at) {
    const prior = classify({ ...row, search: '', protection: null }, 0);
    if (!direct || prior.state !== 'unknown') return;
  }
  row.source = 'monitor';
  row.recordedAt = new Date(reading.at);
  row.outcome = reading.reason === 'biz_open' ? 'opened' : reading.reason === 'biz_closed' ? 'closed' : 'unverified';
  row.reason = reading.reason;
  row.code = reading.code ?? null;
}

function publicRow(row: Store, result: ReturnType<typeof classify>) {
  const { brandId, brandName, country, shopId, appShopId, city, name, recordedAt, poolName } = row;
  const showCode = result.reason === 'opening_rejected' || (result.state === 'unknown' && result.reason !== 'stale');
  return { brandId, brandName, country, shopId, appShopId, city, name, recordedAt, poolName,
    source: row.source, code: showCode ? row.code : null, ...result };
}

const priority: Record<State, number> = { closed: 0, unknown: 1, protected: 2, open: 3 };

function report(snapshot: Snapshot, query: StoreMonitorQuery) {
  const { stores, asOf } = snapshot;
  const cutoff = asOf.getTime() - query.hours * HOUR;
  const search = normalize(query.search ?? '');
  const brands = new Map<string, string>();
  const cities = new Set<string>();
  const counts = totals();
  const groups = new Map<string, ReturnType<typeof totals> & { key: string; name: string }>();
  const matches: { row: Store; result: ReturnType<typeof classify> }[] = [];
  let lastVerified: Date | null = null;
  let closedByRejection = 0;
  let independentReadings = 0;
  let liveStores = 0;
  for (const row of stores) {
    if (query.country && row.country !== query.country) continue;
    brands.set(row.brandId, row.brandName);
    if (query.brandId && row.brandId !== query.brandId) continue;
    if (row.city) cities.add(row.city);
    if (query.city && row.city !== query.city) continue;
    if (search && !row.search.includes(search)) continue;
    if (row.live) liveStores++;
    if (row.source === 'monitor') independentReadings++;
    const result = classify(row, cutoff);
    const state = result.state;
    if (state === 'closed' && result.reason === 'opening_rejected') closedByRejection++;
    if ((result.reason === 'biz_open' || result.reason === 'biz_closed')
      && row.recordedAt && (!lastVerified || row.recordedAt > lastVerified)) {
      lastVerified = row.recordedAt;
    }
    counts.total++;
    counts[state]++;
    const city = query.group === 'city';
    const key = city ? row.city || '' : row.brandId;
    let bucket = groups.get(key);
    if (!bucket) {
      bucket = { key, name: city ? key : row.brandName, ...totals() };
      groups.set(key, bucket);
    }
    bucket.total++;
    bucket[state]++;
    if (!query.state || query.state === state) matches.push({ row, result });
  }
  // Show closed stores first. Within each state prefer the most recent evidence.
  matches.sort((a, b) => priority[a.result.state] - priority[b.result.state]
    || (b.row.recordedAt?.getTime() ?? 0) - (a.row.recordedAt?.getTime() ?? 0)
    || a.row.shopId.localeCompare(b.row.shopId));
  const page = Math.min(query.page, Math.max(1, Math.ceil(matches.length / pageSize)));
  const start = (page - 1) * pageSize;
  const metric = query.state ?? 'total';
  return {
    download: () => matches.map(({ row, result }) => publicRow(row, result)),
    response: {
      asOf, lastVerified, liveStores, independentReadings, counts, closedByRejection, page, pageSize, total: matches.length,
      brands: Array.from(brands, ([id, name]) => ({ id, name })).sort((a, b) => a.name.localeCompare(b.name)),
      cities: [...cities].sort((a, b) => a.localeCompare(b)),
      groups: [...groups.values()].filter(g => g[metric] > 0)
        .sort((a, b) => b[metric] - a[metric] || b.total - a.total || a.name.localeCompare(b.name)),
      rows: matches.slice(start, start + pageSize).map(({ row, result }) => publicRow(row, result)),
    },
  };
}

@Injectable()
export class StoreMonitorService {
  private cache?: Snapshot;
  private loading?: Promise<Snapshot>;

  constructor(private readonly prisma: PrismaService, private readonly readings?: StoreMonitorReadings) {}

  async read(query: StoreMonitorQuery) {
    return report(await this.snapshot(), query);
  }

  private async snapshot() {
    if (this.cache && Date.now() - this.cache.asOf.getTime() < CACHE_MS) return this.cache;
    if (!this.loading) {
      this.loading = this.load(new Date()).then(snapshot => this.cache = snapshot)
        .finally(() => { this.loading = undefined; });
    }
    return this.loading;
  }

  private async load(asOf: Date): Promise<Snapshot> {
    const since = new Date(asOf.getTime() - 24 * HOUR);
    // One row per current shop even if pools overlap. Restrict result lookups to recent LIVE
    // brand runs (indexed by brand_run_id). Independent DiDi readings are merged below.
    const observations = await this.prisma.$queryRaw<Observation[]>`
      WITH scope AS (
        SELECT pb.brand_id, bool_or(p.active AND NOT p.dry_run) AS live
        FROM auto_open_pool_brand pb JOIN auto_open_pool p ON p.id = pb.pool_id
        GROUP BY pb.brand_id
      ), latest AS (
        SELECT DISTINCT ON (r.shop_id, r.app_shop_id, b.brand_id)
          r.shop_id, r.app_shop_id, b.brand_id, r.outcome, r.reason, r.code, r.recorded_at, p.name
        FROM auto_open_execution e
        JOIN auto_open_pool p ON p.id = e.pool_id
        JOIN auto_open_brand_execution b ON b.execution_id = e.id
        JOIN LATERAL (
          SELECT shop_id, app_shop_id, outcome, reason, code, recorded_at
          FROM auto_open_shop_result
          WHERE brand_run_id = b.id AND recorded_at BETWEEN ${since} AND ${asOf}
            AND outcome <> 'simulation'
          OFFSET 0
        ) r ON true
        WHERE NOT e.dry_run AND e.remote_writes_enabled AND e.shops_unverified IS NOT NULL
          AND (e.finished_at >= ${since} OR e.finished_at IS NULL)
        ORDER BY r.shop_id, r.app_shop_id, b.brand_id, r.recorded_at DESC, e.created_at DESC, e.id
      )
      SELECT s.id, s.brand_id AS "brandKey", b.application_id AS "applicationId", s.shop_id AS "shopId", s.app_shop_id AS "appShopId",
        s.name, s.city, b.brand_id AS "brandId", b.brand_name AS "brandName", b.country::text AS country,
        scope.live, l.name AS "poolName", l.outcome, l.reason, l.code, l.recorded_at AS "recordedAt"
      FROM scope JOIN brand b ON b.id = scope.brand_id JOIN shop s ON s.brand_id = b.id
      LEFT JOIN latest l ON l.shop_id = s.shop_id AND l.app_shop_id = s.app_shop_id AND l.brand_id = b.id
      WHERE b.deleted_at IS NULL AND s.deleted_at IS NULL
    `;
    const emergencies = await this.prisma.storeEmergency.findMany({
      where: storeEmergencyLiveWhere(),
      select: { mode: true, brandId: true, targets: { select: { shopId: true } } },
    });
    const allBrand = new Set(emergencies.filter(e => e.mode === 'all_brand').map(e => e.brandId));
    const targeted = new Set(emergencies.filter(e => e.mode === 'shop_list')
      .flatMap(e => e.targets.map(t => e.brandId + ':' + t.shopId)));
    const cr = await this.prisma.storeCrClosure.findMany({
      where: activeCrClosureWhere(asOf), select: { shopId: true },
    });
    const blocked = new Set(cr.map(c => c.shopId));
    let latest: Map<string, Reading> | undefined;
    if (this.readings) {
      let timeout: ReturnType<typeof setTimeout> | undefined;
      try {
        latest = await Promise.race([
          this.readings.latest(asOf),
          new Promise<never>((_, reject) => { timeout = setTimeout(() => reject(new Error('Cache timeout')), 2000); }),
        ]);
      } catch {
        Logger.warn('Independent readings unavailable, using existing Auto Open evidence', 'StoreMonitor');
      } finally {
        clearTimeout(timeout);
      }
    }
    for (const row of observations) applyReading(row, latest?.get(monitorKey(row)));
    const stores = observations.map((o): Store => ({
      ...o,
      protection: allBrand.has(o.brandKey) || targeted.has(o.brandKey + ':' + o.id) ? 'emergency'
        : blocked.has(o.id) ? 'cr' : null,
      search: normalize([o.shopId, o.appShopId, o.name, o.city, o.brandId, o.brandName].join(' ')),
    }));
    return { asOf, stores };
  }
}
