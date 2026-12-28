import { Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { JobPrismaService } from '../prisma/prisma.service';

type Target = { shopId: string; appShopId: string };
type Scope = { id: string; brandId: string; application: {id: string; appId: string} };
export type Observation = Target & { at: Date; reason: string; brandId: string | null };
export interface Summary { brandId: string; verified: number; stale: number; pending: number; lastFull: Date | null }
export type Pending = Target & { brandId: string; app: string; checked: Date };

@Injectable()
export class StoreFreshnessService {
  constructor(private readonly db: JobPrismaService) {}

  async application(id: string, app: string, at: Date, total: number, failures: number) {
    await this.db.$executeRaw`
      INSERT INTO application_fetch_check AS h(application_id,remote_app,checked_at,complete_at,returned,unresolved)
      VALUES (${id}::uuid,${app},${at},${failures ? null : at}::timestamptz,${total},${failures})
      ON CONFLICT (application_id) DO UPDATE SET remote_app=EXCLUDED.remote_app,
      checked_at=EXCLUDED.checked_at,returned=EXCLUDED.returned,unresolved=EXCLUDED.unresolved,
      complete_at=coalesce(EXCLUDED.complete_at,CASE WHEN h.remote_app=EXCLUDED.remote_app THEN h.complete_at END)
      WHERE h.checked_at <= EXCLUDED.checked_at`;
  }

  // Persist only the exact tuple observed, using the transaction that verified
  // the link. A failed attempt cannot erase or advance the last success.
  async record(tx: Prisma.TransactionClient, scope: Scope, active: Target[], observations: Map<string, Observation>,
    startedAt: Date, retry = false) {
    const input = active.map(row => {
      const seen = observations.get(row.shopId);
      const reason = !seen ? 'missing' : seen.appShopId !== row.appShopId ? 'mapping'
        : seen.brandId && seen.brandId !== scope.brandId ? 'other_brand' : seen.reason;
      return { ...row, at: seen?.at ?? startedAt, reason };
    });
    if (!input.length) return;
    await tx.$executeRaw`
      INSERT INTO store_fetch_check AS h(shop_uuid,application_id,brand_id,remote_brand,remote_app,
        shop_id,app_shop_id,checked_at,confirmed_at,reason,retries)
      SELECT s.id,${scope.application.id}::uuid,s.brand_id,${scope.brandId},${scope.application.appId},
        s.shop_id,s.app_shop_id,r.at,CASE WHEN r.reason='confirmed' THEN r.at END,r.reason,0
      FROM jsonb_to_recordset(${JSON.stringify(input)}::jsonb) r("shopId" text,"appShopId" text,at timestamptz,reason text)
      JOIN shop s ON s.shop_id=r."shopId" AND s.app_shop_id=r."appShopId"
        AND s.brand_id=${scope.id}::uuid AND s.deleted_at IS NULL
      ORDER BY s.id
      ON CONFLICT (shop_uuid) DO UPDATE SET
        application_id=EXCLUDED.application_id,brand_id=EXCLUDED.brand_id,remote_brand=EXCLUDED.remote_brand,
        remote_app=EXCLUDED.remote_app,shop_id=EXCLUDED.shop_id,app_shop_id=EXCLUDED.app_shop_id,
        checked_at=EXCLUDED.checked_at,reason=EXCLUDED.reason,
        retries=CASE WHEN ${retry} THEN h.retries+1 ELSE 0 END,
        confirmed_at=coalesce(EXCLUDED.confirmed_at,CASE WHEN
          (h.application_id,h.brand_id,h.remote_brand,h.remote_app,h.shop_id,h.app_shop_id)=
          (EXCLUDED.application_id,EXCLUDED.brand_id,EXCLUDED.remote_brand,EXCLUDED.remote_app,EXCLUDED.shop_id,EXCLUDED.app_shop_id)
          THEN h.confirmed_at END)
      WHERE h.checked_at <= EXCLUDED.checked_at`;
    this.cached = undefined;
  }

  private cached?: { expires: number; rows: Map<string, Summary> };
  async summary() {
    if (this.cached && this.cached.expires > Date.now()) return this.cached.rows;
    const result = await this.db.$queryRaw<Summary[]>`
      SELECT b.id AS "brandId",
        count(*) FILTER (WHERE h.reason='confirmed' AND h.confirmed_at >= now()-interval '24 hours')::int AS verified,
        count(*) FILTER (WHERE h.confirmed_at < now()-interval '24 hours')::int AS stale,
        count(*) FILTER (WHERE h.confirmed_at IS NULL OR
          (h.confirmed_at >= now()-interval '24 hours' AND h.reason <> 'confirmed'))::int AS pending,
        max(ac.complete_at) AS "lastFull"
      FROM brand b JOIN application a ON b.application_id=a.id AND a.deleted_at IS NULL
      JOIN shop s ON s.brand_id=b.id AND s.deleted_at IS NULL
      LEFT JOIN store_fetch_check h ON h.shop_uuid=s.id AND h.brand_id=b.id AND h.application_id=a.id
        AND h.remote_app=a.app_id AND h.remote_brand=b.brand_id AND h.shop_id=s.shop_id AND h.app_shop_id=s.app_shop_id
      LEFT JOIN application_fetch_check ac ON ac.application_id=a.id AND ac.remote_app=a.app_id
      WHERE b.deleted_at IS NULL GROUP BY b.id`;
    const rows = new Map(result.map(row => [row.brandId, row]));
    this.cached = { rows, expires: Date.now() + 60_000 };
    return rows;
  }

  async details(brandId: string) {
    return this.db.$queryRaw`
      SELECT s.shop_id AS "shopId",s.app_shop_id AS "appShopId",s.name,
        h.checked_at AS "checkedAt", h.confirmed_at AS "confirmedAt", h.reason
      FROM brand b JOIN application a ON a.id=b.application_id AND a.deleted_at IS NULL
      JOIN shop s ON s.brand_id=b.id AND s.deleted_at IS NULL
      LEFT JOIN store_fetch_check h ON h.shop_uuid=s.id AND h.brand_id=b.id AND h.application_id=a.id
        AND h.remote_app=a.app_id AND h.remote_brand=b.brand_id AND h.shop_id=s.shop_id AND h.app_shop_id=s.app_shop_id
      WHERE b.id=${brandId}::uuid AND b.deleted_at IS NULL
      ORDER BY (h.reason='confirmed') ASC NULLS FIRST, h.confirmed_at ASC NULLS FIRST, s.shop_id`;
  }

  async stillPending(tx: Prisma.TransactionClient, pending: Pending[], remoteBrand: string, remoteApp: string) {
    return tx.$queryRaw<Target[]>`
      SELECT h.shop_id AS "shopId", h.app_shop_id AS "appShopId"
      FROM store_fetch_check h
      JOIN jsonb_to_recordset(${JSON.stringify(pending)}::jsonb)
        r("shopId" text,"appShopId" text,"brandId" uuid,app uuid,checked timestamptz)
        ON h.shop_id=r."shopId" AND h.app_shop_id=r."appShopId" AND h.brand_id=r."brandId"
        AND h.application_id=r.app AND h.checked_at=r.checked
      JOIN shop s ON s.id=h.shop_uuid AND s.brand_id=h.brand_id AND s.deleted_at IS NULL
        AND s.shop_id=h.shop_id AND s.app_shop_id=h.app_shop_id
      WHERE h.remote_brand=${remoteBrand} AND h.remote_app=${remoteApp}
        AND h.reason IN ('limited','transient') AND h.retries<2
      FOR UPDATE OF h,s SKIP LOCKED`;
  }

  async pending() {
    return this.db.$queryRaw<Pending[]>`
      SELECT h.brand_id AS "brandId",h.application_id AS app,h.shop_id AS "shopId",
        h.app_shop_id AS "appShopId",h.checked_at AS checked
      FROM store_fetch_check h JOIN shop s ON s.id=h.shop_uuid AND s.shop_id=h.shop_id
        AND s.app_shop_id=h.app_shop_id AND s.brand_id=h.brand_id AND s.deleted_at IS NULL
      JOIN brand b ON b.id=s.brand_id AND b.deleted_at IS NULL AND b.application_id=h.application_id AND b.brand_id=h.remote_brand
      JOIN application a ON b.application_id=a.id AND a.app_id=h.remote_app AND a.deleted_at IS NULL
      JOIN auto_fetch_pool p ON p.country=b.country AND p.kind='stores' AND p.active
      LEFT JOIN auto_fetch_pool_brand pb ON pb.brand_id=b.id AND pb.pool_id=p.id
      WHERE h.reason IN ('limited','transient') AND h.retries<2
        AND h.checked_at < now()-interval '45 minutes' AND h.checked_at > now()-interval '24 hours'
        AND coalesce(pb.active,true) AND (b.ka_type='KA' OR (b.ka_type='CKA' AND pb.manually_included))
        AND NOT EXISTS (SELECT 1 FROM auto_fetch_execution x WHERE x.pool_id=p.id AND x.status IN ('pending','running'))
      ORDER BY h.checked_at,h.shop_uuid LIMIT 30`;
  }
}
