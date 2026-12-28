import { setTimeout as delay } from 'node:timers/promises';
import { deprioritizeJobs } from '../prisma/pool-control';

// Process-wide limits for non-critical, read-only store requests. Neither
// order acceptance nor emergency actions ever wait on these queues.
type Endpoint = 'auth' | 'detail' | 'list';
type Lane = { running: number; next: number };
type Slot = { lane: Lane; type: Endpoint; run: () => void };

export class DidiReadBudget {
  private readonly lanes = new Map<string, Lane>();
  private readonly waiting: Slot[] = [];
  private active = 0;
  private timer?: NodeJS.Timeout;

  constructor(private readonly listInterval = 20_000) {}

  async read<T>(app: string, type: Endpoint, task: () => Promise<T>, signal?: AbortSignal): Promise<T> {
    signal?.throwIfAborted();
    const key = type + ':' + app;
    const lane = this.lanes.get(key) ?? { running: 0, next: 0 };
    this.lanes.set(key, lane);
    await new Promise<void>((resolve, reject) => {
      const start = () => { signal?.removeEventListener('abort', abort); resolve(); };
      const slot = {lane, type, run: start};
      const abort = () => {
        const i = this.waiting.indexOf(slot);
        if (i !== -1) this.waiting.splice(i, 1);
        reject(signal?.reason);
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
      if (!lane.running && lane.next <= Date.now() && !this.waiting.some(slot => slot.lane === lane)) {
        this.lanes.delete(key);
      }
      this.pump();
    }
  }

  private pump() {
    clearTimeout(this.timer);
    const pressure = deprioritizeJobs();
    const max = pressure ? 5 : 18;
    const now = Date.now();
    let wake = Infinity;
    for (let i = 0; i < this.waiting.length && this.active < max;) {
      const {lane, type, run} = this.waiting[i];
      if (lane.running >= (type === 'list' ? 1 : pressure ? 2 : 6)) { i++; continue; }
      if (lane.next > now) { wake = Math.min(wake, lane.next); i++; continue; }
      this.waiting.splice(i, 1);
      this.active++;
      lane.running++;
      if (type === 'list') lane.next = now + this.listInterval;
      run();
    }
    if (wake !== Infinity) this.timer = setTimeout(() => this.pump(), Math.max(1, wake - now));
  }
}

const shared = new DidiReadBudget();
export async function storeRead<T>(
  app: string, type: Endpoint, task: () => Promise<T>, signal?: AbortSignal,
) {
  if (process.env.NODE_ENV !== 'production') return task();
  if (deprioritizeJobs()) await delay(250, undefined, {signal});
  return shared.read(app, type, task, signal);
}
