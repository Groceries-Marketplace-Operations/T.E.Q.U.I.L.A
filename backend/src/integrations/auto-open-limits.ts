import { BATCH_SIZE, COOLDOWN_BATCH_MS, sleep } from '../queue/handlers/didi-food.util';

// One Nest worker owns both queues. A shop holds its slot across auth, POST and
// immediate readback. The two permits on provider writes leave room for CR.
class Slots {
  private readonly waiting: Array<() => void> = [];
  constructor(private available: number) {}

  async run<T>(operation: () => Promise<T>) {
    if (this.available > 0) this.available--;
    else await new Promise<void>(resume => this.waiting.push(resume));
    try { return await operation(); }
    finally {
      const next = this.waiting.shift();
      if (next) next();
      else this.available++;
    }
  }
}

const DAY = 86_400_000;

export class AutoOpenLimits {
  private readonly global = new Slots(10);
  private readonly apps = new Map<string, { slots: Slots; started: number; resumeAt: number }>();
  private readonly writes = new Slots(2);
  private readonly authFailures = new Map<string, { at: number; repeated: boolean }>();
  private readonly cooldownMs: number;

  constructor(minutes?: string | number) {
    const value = minutes === undefined || String(minutes).trim() === '' ? 360 : Number(minutes);
    this.cooldownMs = (Number.isInteger(value) && value >= 0 && value <= 1440 ? value : 360) * 60_000;
  }

  shop<T>(appId: string, work: () => Promise<T>) {
    const app = this.apps.get(appId) ?? { slots: new Slots(4), started: 0, resumeAt: 0 };
    this.apps.set(appId, app);
    return app.slots.run(async () => {
      // Shared applications may have several brands in different batches.
      // Keep their combined cooldown even when those batches do not align.
      const wait = app.resumeAt - Date.now();
      if (wait > 0) await sleep(wait);
      if (++app.started === BATCH_SIZE) {
        app.resumeAt = Date.now() + COOLDOWN_BATCH_MS;
        app.started = 0;
      }
      return this.global.run(work);
    });
  }

  write<T>(work: () => Promise<T>) {
    return this.writes.run(work);
  }

  // Store no token, secret or provider text. A manual run always checks live auth.
  coolingDown(key: string, scheduled: boolean) {
    const entry = this.authFailures.get(key);
    return scheduled && !!entry?.repeated && Date.now() - entry.at < this.cooldownMs;
  }

  recordAuth(key: string, rejected10101: boolean) {
    if (!this.cooldownMs) return;
    const previous = this.authFailures.get(key);
    this.authFailures.delete(key);
    if (!rejected10101) return;
    const at = Date.now();
    if (this.authFailures.size >= 25_000) {
      const oldest = this.authFailures.keys().next().value;
      if (oldest !== undefined) this.authFailures.delete(oldest);
    }
    this.authFailures.set(key, { at, repeated: !!previous && at - previous.at < DAY });
  }
}
