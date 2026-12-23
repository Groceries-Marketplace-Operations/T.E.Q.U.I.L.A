import { Injectable } from '@nestjs/common';
import { InjectQueue } from '@nestjs/bullmq';
import type { Queue } from 'bullmq';
import { randomUUID } from 'node:crypto';
import { setImmediate as yieldToIO } from 'node:timers/promises';
import type { OpeningEvidence } from './auto-open-verification';

export const INTERVAL_MINUTES = 30;
const PREFIX = 'tequila:store-monitor:v1:';
const LOCK = PREFIX + 'owner';
const CURSOR = PREFIX + 'cursor';
const TTL = 86400;
const slotKey = (minute: number) => PREFIX + 'slot:' + (minute % INTERVAL_MINUTES);

export interface MonitorShop {
  id: string;
  brandKey: string;
  applicationId: string | null;
  shopId: string;
  appShopId: string;
}

export type Reading = {
  key: string;
  at: number;
  reason: OpeningEvidence['reason'];
  code?: string;
};

export function monitorKey(s: MonitorShop) {
  // A reassignment, a new application or a changed external identifier invalidates the old reading.
  return JSON.stringify([s.id, s.brandKey, s.applicationId, s.shopId, s.appShopId]);
}

interface Claim {
  minute: number;
  owner: string;
  deferred: string[];
}

// Compare ownership and advance the cursor atomically. The cursor also prevents a second
// process from dispatching the same minute once the first has already finished.
const claimScript = `
  if redis.call('exists',KEYS[1]) == 1 then return nil end
  local current = tonumber(ARGV[1])
  local cursor = redis.call('get',KEYS[2])
  local minute = current
  local deferred = '[]'
  if cursor then
    local previous = cjson.decode(cursor)
    minute = math.max(current - tonumber(ARGV[3]) + 1, previous.minute + 1)
    if minute > current then return nil end
    deferred = previous.deferred
  end
  redis.call('set',KEYS[1],ARGV[2],'EX',120)
  return {minute, deferred}
`;
const publishScript = `
  if redis.call('get',KEYS[1]) ~= ARGV[1] then return 0 end
  redis.call('set',KEYS[2],ARGV[2],'EX',ARGV[4])
  redis.call('set',KEYS[3],ARGV[3],'EX',ARGV[4])
  redis.call('del',KEYS[1])
  return 1
`;

@Injectable()
export class StoreMonitorReadings {
  constructor(@InjectQueue('store-monitor') private readonly queue: Queue) {}

  async claim(now: number): Promise<Claim | null> {
    const redis = await this.queue.client;
    redis.defineCommand('claimStoreMonitor', { numberOfKeys: 2, lua: claimScript });
    const owner = randomUUID();
    const pair = await redis.runCommand('claimStoreMonitor',
      [LOCK, CURSOR, Math.floor(now / 60000), owner, INTERVAL_MINUTES]);
    return pair ? { minute: Number(pair[0]), owner, deferred: JSON.parse(pair[1]) } : null;
  }

  async publish(claim: Claim, readings: Reading[], deferred: string[]) {
    const redis = await this.queue.client;
    let snapshot = readings;
    if (deferred.length) {
      // Keep an earlier reading with its original timestamp if a live order took priority.
      const previous = await redis.get(slotKey(claim.minute));
      if (previous) {
        const waiting = new Set(deferred);
        const retained = (JSON.parse(previous) as Reading[]).filter(r =>
          r.at > Date.now() - TTL * 1000 && waiting.has(JSON.parse(r.key)[0]));
        snapshot = [...readings, ...retained];
      }
    }
    redis.defineCommand('publishStoreMonitor', { numberOfKeys: 3, lua: publishScript });
    const cursor = JSON.stringify({ minute: claim.minute, deferred: JSON.stringify(deferred) });
    const ok = await redis.runCommand('publishStoreMonitor', [
      LOCK, slotKey(claim.minute), CURSOR, claim.owner, JSON.stringify(snapshot), cursor, TTL,
    ]);
    if (!ok) throw new Error('Store monitor lease expired');
  }

  async latest(asOf: Date) {
    const redis = await this.queue.client;
    const rows = new Map<string, Reading>();
    const end = asOf.getTime();
    // Bounded rotating snapshots, not a log. Yield between chunks for incoming webhooks.
    for (let i = 0; i < INTERVAL_MINUTES; i++) {
      const raw = await redis.get(slotKey(i));
      if (!raw) continue;
      for (const row of JSON.parse(raw) as Reading[]) {
        if (row.at > end || !(row.at > end - TTL * 1000)) continue;
        if ((rows.get(row.key)?.at ?? 0) < row.at) rows.set(row.key, row);
      }
      await yieldToIO();
    }
    return rows;
  }
}
