import { setTimeout as delay } from 'node:timers/promises';

export const poolDefaults = { orders: 5, api: 5, open: 4, jobs: 4, sftp: 3 } as const;
export type PoolRole = keyof typeof poolDefaults;
export const roles = Object.keys(poolDefaults) as PoolRole[];

export function limitFor(role: PoolRole) {
  const value = Number(process.env['PRISMA_' + role.toUpperCase() + '_LIMIT']);
  const max = role === 'sftp' ? 4 : 12;
  return Number.isInteger(value) && value >= 3 && value <= max ? value : poolDefaults[role];
}

export function poolUrl(input: string, role: PoolRole) {
  const url = new URL(input);
  url.searchParams.set('connection_limit', String(limitFor(role)));
  url.searchParams.set('application_name', 'tequila-' + role);
  // Bound the wait of background jobs before trying another read. Never retry a provider write.
  if (role === 'jobs' || role === 'sftp') url.searchParams.set('pool_timeout', '4');
  return url.toString();
}

export function poolTimeout(error: unknown) {
  return (error as {code?: string} | null)?.code === 'P2024';
}

// Only for reads and guarded, idempotent status updates. P2024 occurs before acquiring a connection.
export async function retryPoolWait<T>(read: () => Promise<T>, retries = 2): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    try { return await read(); } catch (error) {
      if (!poolTimeout(error) || attempt >= retries) throw error;
      await delay((150 + Math.random() * 100) * 2 ** attempt);
    }
  }
}

export const retryRead = retryPoolWait;

// A small rolling window per process. No SQL, identifiers or request data are retained.
class PoolWindow {
  active = 0;
  failures = 0;
  private durations: number[] = [];
  private cursor = 0;
  private throttleUntil = 0;
  private saturatedSince = 0;

  constructor(private readonly role: PoolRole) {}

  get pressured() {
    return this.throttleUntil > Date.now() ||
      (this.saturatedSince > 0 && Date.now() - this.saturatedSince >= 250);
  }

  async measure<T>(operation: () => Promise<T>) {
    const start = Date.now();
    if (++this.active >= limitFor(this.role) && !this.saturatedSince) this.saturatedSince = start;
    try { return await operation(); } catch (error) {
      if (poolTimeout(error)) {
        this.failures++;
        this.throttleUntil = Date.now() + 30_000;
      }
      throw error;
    } finally {
      const duration = Date.now() - start;
      if (--this.active < limitFor(this.role)) this.saturatedSince = 0;
      this.durations[this.cursor++ % 256] = duration;
      if (duration >= 1500) this.throttleUntil = Math.max(this.throttleUntil, Date.now() + 5_000);
    }
  }

  snapshot() {
    const sorted = [...this.durations].sort((a,b) => a-b);
    return {
      role: this.role, limit: limitFor(this.role), inFlight: this.active, timeouts: this.failures,
      p95Ms: sorted[Math.ceil(sorted.length * .95) - 1] ?? null, pressure: this.pressured,
    };
  }
}

export const pools = {
  orders: new PoolWindow('orders'), api: new PoolWindow('api'),
  open: new PoolWindow('open'), jobs: new PoolWindow('jobs'), sftp: new PoolWindow('sftp'),
};

export function deprioritizeJobs() {
  return pools.orders.pressured || pools.api.pressured;
}

export async function yieldToOrders() {
  if (deprioritizeJobs()) await delay(150 + Math.floor(Math.random() * 100));
}
