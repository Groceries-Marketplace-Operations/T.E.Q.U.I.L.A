import { setTimeout as delay } from 'node:timers/promises';
import { deprioritizeJobs } from '../prisma/pool-control';

// Process-wide limits for non-critical, read-only store requests. Neither
// order acceptance nor emergency actions ever wait on these queues.
type Endpoint = 'auth' | 'detail' | 'list';
type Priority = 'background' | 'hours';
type Lane = { running: number; next: number; pausedUntil: number; level: number; healthy: number; };
type Slot = {
  lane: Lane; type: Endpoint; hours: boolean; run: () => void;
  reject: (error: Error) => void;
};

export function parseRetryAfterMs(header?: string | null) {
  const raw = header?.trim() ?? '';
  if (/^\d+$/.test(raw)) return Math.min(Number(raw), 2_147_483_647) * 1_000;
  if (!raw.endsWith('GMT')) return 0;
  const until = Date.parse(raw);
  return Number.isFinite(until) ? Math.max(0, until - Date.now()) : 0;
}

// Respect a long provider pause without parking a worker for the entire interval.
export class DetailCooldownError extends Error {
  constructor(readonly retryAfterMs: number) {
    super('GET shop/detail rate limited (errno=10005)');
  }
}

export class DidiReadBudget {
  private readonly lanes = new Map<string, Lane>();
  private readonly waiting: Slot[] = [];
  private active = 0;
  private timer?: NodeJS.Timeout;
  private nextDetail = 0;
  private consecutiveHours = 0;
  private lastLimited?: { app: string; at: number };
  private slowUntil = 0;

  // Spacing is independent of in-flight caps. Baseline 10 detail starts/s/app,
  // 40/s across all apps. List and authentication have their own lanes.
  constructor(
    private readonly listInterval = 20_000,
    private readonly appInterval = 100,
    private readonly globalInterval = 25,
  ) {}

  private lane(app: string, type: Endpoint) {
    const key = type + ':' + app;
    let lane = this.lanes.get(key);
    if (!lane) {
      lane = { running: 0, next: 0, pausedUntil: 0, level: 0, healthy: 0 };
      this.lanes.set(key, lane);
    }
    return lane;
  }

  recordDetailLimit(app: string, retryAfter?: string | null) {
    const lane = this.lane(app, 'detail');
    const now = Date.now();
    // Count simultaneous failures as one incident. New incidents slow the
    // affected app progressively, independently from each shop's retry timer.
    if (now >= lane.pausedUntil) lane.level = Math.min(4, lane.level + 1);
    lane.healthy = 0;
    const pause = Math.max(3_000 * 2 ** (lane.level - 1), parseRetryAfterMs(retryAfter));
    lane.pausedUntil = Math.max(lane.pausedUntil, now + pause);
    lane.next = Math.max(lane.next, lane.pausedUntil);
    if (this.lastLimited && this.lastLimited.app !== app && now - this.lastLimited.at < 30_000) {
      this.slowUntil = now + 30_000;
    }
    this.lastLimited = { app, at: now };
    this.pump();
    return lane.pausedUntil - now;
  }

  recordDetailSuccess(app: string) {
    const lane = this.lanes.get('detail:' + app);
    // Late successes already in flight must not cancel a newer cooldown.
    if (lane?.level && Date.now() >= lane.pausedUntil && ++lane.healthy >= 8) {
      lane.level--;
      lane.healthy = 0;
    }
  }

  async read<T>(
    app: string, type: Endpoint, task: () => Promise<T>,
    signal?: AbortSignal, priority: Priority = 'background',
  ): Promise<T> {
    signal?.throwIfAborted();
    const lane = this.lane(app, type);
    await new Promise<void>((resolve, reject) => {
      const cleanup = () => signal?.removeEventListener('abort', abort);
      const slot: Slot = {
        lane, type, hours: type === 'detail' && priority === 'hours',
        run: () => { cleanup(); resolve(); },
        reject: error => { cleanup(); reject(error); },
      };
      const abort = () => {
        const i = this.waiting.indexOf(slot);
        if (i !== -1) this.waiting.splice(i, 1);
        slot.reject(signal?.reason);
        this.pump();
      };
      signal?.addEventListener('abort', abort, {once: true});
      this.waiting.push(slot);
      this.pump();
    });
    try {
      signal?.throwIfAborted();
      return await task();
    } finally {
      lane.running--;
      this.active--;
      if (!lane.running && !lane.level && lane.next <= Date.now() && !this.waiting.some(slot => slot.lane === lane)) {
        this.lanes.delete(type + ':' + app);
      }
      this.pump();
    }
  }

  private pump() {
    clearTimeout(this.timer);
    const pressure = deprioritizeJobs();
    const max = pressure ? 5 : 18;
    const now = Date.now();
    while (this.active < max && this.waiting.length) {
      let wake = Infinity, hours = -1, background = -1;
      for (let i = 0; i < this.waiting.length; i++) {
        const slot = this.waiting[i];
        const {lane, type} = slot;
        const remaining = lane.pausedUntil - now;
        if (remaining > (slot.hours ? 300_000 : 30_000)) {
          // Background monitoring has an 85 s collection deadline.
          this.waiting.splice(i--, 1);
          slot.reject(new DetailCooldownError(remaining));
          continue;
        }
        if (lane.running >= (type === 'list' ? 1 : pressure ? 2 : 6)) continue;
        const next = type === 'detail' ? Math.max(lane.next, this.nextDetail) : lane.next;
        if (next > now) { wake = Math.min(wake, next); continue; }
        if (slot.hours && hours === -1) hours = i;
        if (!slot.hours && background === -1) background = i;
        if (hours !== -1 && background !== -1) break;
      }
      if (hours === -1 && background === -1) {
        if (wake !== Infinity) this.timer = setTimeout(() => this.pump(), Math.max(1, wake - now));
        break;
      }
      // Prefer operator work, but allow background jobs through under sustained load.
      const preferHours = background === -1 || (hours !== -1 && this.consecutiveHours < 3);
      const [{ lane, type, run }] = this.waiting.splice(preferHours ? hours : background, 1);
      this.active++;
      lane.running++;
      if (type === 'list') lane.next = now + this.listInterval;
      if (type === 'detail') {
        this.consecutiveHours = preferHours ? this.consecutiveHours + 1 : 0;
        lane.next = now + this.appInterval * 2 ** lane.level;
        this.nextDetail = now + this.globalInterval * (pressure || now < this.slowUntil ? 2 : 1);
      }
      run();
    }
  }
}

const shared = new DidiReadBudget();

export function recordDetailLimit(app: string, retryAfter?: string | null) {
  if (process.env.NODE_ENV !== 'production') return parseRetryAfterMs(retryAfter);
  return shared.recordDetailLimit(app, retryAfter);
}

export function recordDetailSuccess(app: string) {
  if (process.env.NODE_ENV === 'production') shared.recordDetailSuccess(app);
}

export async function storeRead<T>(
  app: string, type: Endpoint, task: () => Promise<T>, signal?: AbortSignal, priority?: Priority,
) {
  if (process.env.NODE_ENV !== 'production') return task();
  if (deprioritizeJobs()) await delay(250, undefined, {signal});
  return shared.read(app, type, task, signal, priority);
}
