import { Injectable, Logger } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { setTimeout as delay } from 'node:timers/promises';
import { JobPrismaService } from '../prisma/prisma.service';
import { deprioritizeJobs } from '../prisma/pool-control';
import { getAuthToken } from '../queue/handlers/didi-food.util';
import { OpeningEvidence, openingFailure, openingSecret, verifyOpening } from './auto-open-verification';
import { INTERVAL_MINUTES, MonitorShop, monitorKey, Reading, StoreMonitorReadings } from './store-monitor-readings';

interface Target extends MonitorShop {
  appId: string | null;
  ciphertext: string | null;
}

// Each request uses a fresh store token. Only the two auth GETs and the read-only
// detail GET are reachable. Never store the token, provider payload or error text.
export async function checkStore(shop: Target, encryptionKey = process.env.APP_SECRET_ENCRYPTION_KEY): Promise<Reading> {
  const key = monitorKey(shop);
  // Decrypt only for this call. Never keep decrypted credentials on a work queue.
  const secret = shop.ciphertext && openingSecret(shop.ciphertext, encryptionKey);
  if (!shop.appId || !secret) return { key, at: Date.now(), reason: 'configuration' };
  let result: OpeningEvidence;
  try {
    const token = await getAuthToken(shop.appId, secret, shop.appShopId, AbortSignal.timeout(8000), {background: true});
    result = token ? await verifyOpening(shop, token, shop.appId) : { outcome: 'unverified', reason: 'auth' };
  } catch (err) {
    result = openingFailure(err, 'auth');
  }
  return { key, at: Date.now(), reason: result.reason, code: result.code };
}

interface Lane {
  targets: Target[];
  active: number;
  after: number;
}

function orderKey(t: Pick<MonitorShop, 'applicationId' | 'appShopId'>) {
  return t.applicationId + ':' + t.appShopId;
}

@Injectable()
export class StoreMonitorScheduler {
  private readonly log = new Logger(StoreMonitorScheduler.name);
  private running = false;

  constructor(private readonly db: JobPrismaService, private readonly cache: StoreMonitorReadings) {}

  @Cron('*/5 * * * * *')
  async tick() {
    if (this.running || process.env.NODE_ENV !== 'production'
        || process.env.STORE_MONITOR_READ_ENABLED !== 'true'
        || process.env.SCHEDULED_JOBS_ENABLED === 'false' || deprioritizeJobs()) return;
    this.running = true;
    const started = Date.now();
    try {
      const claim = await this.cache.claim(started);
      if (!claim) return;
      const slot = claim.minute % INTERVAL_MINUTES;
      const shops = await this.targets(slot, claim.deferred);
      const { readings, deferred } = await this.collect(shops, started + 85_000);
      await this.cache.publish(claim, readings, deferred);
      const opened = readings.filter(r => r.reason === 'biz_open').length;
      const closed = readings.filter(r => r.reason === 'biz_closed').length;
      this.log.log(`slot=${slot} read=${readings.length} open=${opened} closed=${closed} unknown=${readings.length - opened - closed} deferred=${deferred.length} elapsedMs=${Date.now() - started}`);
    } catch {
      // Losing Redis or the job DB must not trigger an uncoordinated local scan.
      this.log.warn('Monitor read delayed. Will resume from the last published minute.');
    } finally {
      this.running = false;
    }
  }

  // Shop UUIDs are stable. New stores or a changed ordering never reshuffle the rest.
  // Membership is shared with the dashboard. No dependency on an Auto Open run or schedule.
  async targets(slot: number, deferred: string[]) {
    return this.db.$queryRaw<Target[]>`
      SELECT s.id, s.brand_id AS "brandKey", b.application_id AS "applicationId",
             s.shop_id AS "shopId", s.app_shop_id AS "appShopId",
             a.app_id AS "appId", a.app_secret AS ciphertext
      FROM shop s JOIN brand b ON b.id = s.brand_id
      LEFT JOIN application a ON a.id = b.application_id AND a.deleted_at IS NULL
      WHERE s.deleted_at IS NULL AND b.deleted_at IS NULL
        AND EXISTS (SELECT 1 FROM auto_open_pool_brand pb JOIN auto_open_pool p ON p.id = pb.pool_id
                    WHERE pb.brand_id = b.id AND NOT p.dry_run)
        AND ((get_byte(uuid_send(s.id), 0) * 256 + get_byte(uuid_send(s.id), 1)) % ${INTERVAL_MINUTES} = ${slot}
             OR s.id = ANY(${deferred}::uuid[]))
      ORDER BY (s.id = ANY(${deferred}::uuid[])), s.id
    `;
  }

  private async confirming() {
    const rows = await this.db.didiOrderWebhookEvent.findMany({
      where: {
        type: 'orderNew', startedAt: { gte: new Date(Date.now() - 190_000) },
        OR: [{ status: 'processing' }, { status: 'accepted', acceptedCount: 1, confirmationCalls: { lt: 2 } }],
      },
      select: { applicationId: true, appShopId: true },
    });
    return new Set(rows.map(orderKey));
  }

  async collect(shops: Target[], deadline: number) {
    const readings: Reading[] = [];
    const deferred: string[] = [];
    const lanes = new Map<string | null, Lane>();
    for (const shop of shops) {
      let lane = lanes.get(shop.applicationId);
      if (!lane) {
        lane = { targets: [], active: 0, after: 0 };
        lanes.set(shop.applicationId, lane);
      }
      lane.targets.push(shop);
    }
    const pending = new Set<Promise<void>>();
    const retried = new Set<string>();
    const start = (lane: Lane, shop: Target) => {
      lane.active++;
      lane.after = Date.now() + 215;
      const task = checkStore(shop).then(result => {
        // The shared auth client may receive a non-JSON throttle page without an errno.
        // Back off on ambiguous auth failures too, without labelling them as HTTP 429.
        if (result.code === '10005' || result.code === 'HTTP 429'
            || (result.reason === 'auth' && result.code !== '10101')) {
          lane.after = Date.now() + 3000;
          if (!retried.has(shop.id)) {
            retried.add(shop.id);
            lane.targets.unshift(shop);
            return;
          }
        }
        readings.push(result);
      }).finally(() => {
        lane.active--;
        pending.delete(task);
      });
      pending.add(task);
    };
    let checkAt = 0;
    let busy = new Set<string>();
    try {
      while (Date.now() < deadline) {
        if (!pending.size && ![...lanes.values()].some(l => l.targets.length)) break;
        if (deprioritizeJobs()) {
          await delay(250);
          continue;
        }
        if (Date.now() >= checkAt) {
          busy = await this.confirming();
          checkAt = Date.now() + 5000;
        }
        const now = Date.now();
        if (now >= deadline || deprioritizeJobs()) continue;
        // Never hold a DB connection across DiDi calls. Leave room for orders
        // even during catch-up. Avoid bursts globally and within each application.
        let next: Lane | undefined;
        if (pending.size < 14) {
          for (const lane of lanes.values()) {
            if (lane.active >= 5 || lane.after > now || !lane.targets.length) continue;
            if (!next || lane.targets.length > next.targets.length) next = lane;
          }
        }
        const shop = next?.targets.pop();
        if (next && shop) {
          if (busy.has(orderKey(shop))) {
            deferred.push(shop.id);
            continue;
          }
          start(next, shop);
        }
        await delay(75);
      }
    } finally {
      await Promise.allSettled(pending);
    }
    for (const lane of lanes.values()) for (const s of lane.targets) deferred.push(s.id);
    return { readings, deferred };
  }
}
