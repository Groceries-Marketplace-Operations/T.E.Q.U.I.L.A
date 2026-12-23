import { BATCH_SIZE, COOLDOWN_BATCH_MS, sleep } from '../queue/handlers/didi-food.util';
import { deprioritizeJobs, pools } from '../prisma/pool-control';
import { OpeningEvidence, openingFailure } from './auto-open-verification';

// The write guard uses two transactions at most to keep DB capacity available for CR.
class Slots {
  private readonly waiting: Array<() => void> = [];
  constructor(private available: number) {}

  async run<T>(operation: () => Promise<T>, resumeAt: () => number) {
    for (;;) {
      const wait = resumeAt() - Date.now();
      if (wait > 0) await sleep(wait);
      if (this.available > 0) this.available--;
      else await new Promise<void>(resume => this.waiting.push(resume));
      try {
        // The prior owner may have just observed a rate limit. Give the slot
        // back before sleeping. Once the operation starts it is never retried.
        if (resumeAt() > Date.now()) continue;
        return await operation();
      } finally {
        const next = this.waiting.shift();
        if (next) next();
        else this.available++;
      }
    }
  }
}

function rateLimited(code?: string) {
  return code === '10005' || code === 'HTTP 429';
}

const DAY = 86_400_000;

const GLOBAL = 10;
const MAX_FINAL_READS = 3;
const SLOW_MS = 4_000;
const RECOVER_MS = 30_000;
type Phase = 'opening' | 'readback' | 'verify';
type Work = () => Promise<OpeningEvidence>;

class AppWindow {
  active = 0;
  started = 0;
  nextBatch = 0;
  nextRequest = 0;
  nextDetail = 0;
  limit = 4;
  healthy = 0;
  growAfter = 0;
  lastFinished = 0;

  slowDown(now: number) {
    this.limit = 2;
    this.healthy = 0;
    this.growAfter = now + RECOVER_MS;
  }

  feedback(phase: Phase, result: OpeningEvidence, started: number, pressured: boolean) {
    const now = this.lastFinished = Date.now();
    const { reason, code } = result;
    const limited = rateLimited(code);
    if (limited) {
      // A provider detail throttle must not stop unrelated setStatus requests.
      if (reason === 'detail') this.nextDetail = now + COOLDOWN_BATCH_MS;
      else this.nextRequest = now + COOLDOWN_BATCH_MS;
    }
    // Business rejections (e.g. 10101) do not indicate infrastructure pressure.
    const technical = reason === 'no_ack' || reason === 'guard' || reason === 'identity'
      || reason === 'unknown_status' || /^HTTP 5/.test(code ?? '')
      || (!code && ['auth', 'verify_auth', 'detail', 'request'].includes(reason));
    if (pressured || limited || technical || now - started >= SLOW_MS) {
      this.slowDown(now);
    } else if (phase === 'opening' && reason === 'pending' && now >= this.growAfter) {
      // One clean batch of acknowledged writes per step, including recovery.
      if (++this.healthy >= BATCH_SIZE) {
        this.limit = Math.min(8, this.limit + 2);
        this.healthy = 0;
      }
    }
  }
}

interface Pending {
  app: AppWindow;
  phase: Phase;
  start: () => void;
}

export class AutoOpenLimits {
  private readonly apps = new Map<string, AppWindow>();
  private readonly queue: Pending[] = [];
  private active = 0;
  private finalReads = 0;
  private wake?: ReturnType<typeof setTimeout>;
  private readonly writes = new Slots(2);
  private readonly authFailures = new Map<string, { at: number; repeated: boolean }>();
  private readonly cooldownMs: number;

  constructor(minutes?: string | number) {
    const value = minutes === undefined || String(minutes).trim() === '' ? 360 : Number(minutes);
    this.cooldownMs = (Number.isInteger(value) && value >= 0 && value <= 1440 ? value : 360) * 60_000;
  }

  shop(appId: string, work: Work) {
    return this.schedule(appId, 'opening', work);
  }

  // Continuation of a shop already counted in this batch. It reacquires both
  // network budgets after propagation, without consuming another shop start.
  readback(appId: string, work: Work) {
    return this.schedule(appId, 'readback', work);
  }

  verify(appId: string, work: Work) {
    return this.schedule(appId, 'verify', work);
  }

  private pressured() {
    return pools.open.pressured || deprioritizeJobs();
  }

  private schedule(appId: string, phase: Phase, work: Work): Promise<OpeningEvidence> {
    const app = this.apps.get(appId) ?? new AppWindow();
    this.apps.set(appId, app);
    return new Promise((resolve, reject) => {
      const start = async () => {
        const started = Date.now();
        try {
          const evidence = await work();
          app.feedback(phase, evidence, started, this.pressured());
          resolve(evidence);
        } catch (error) {
          // A final verification may fail while authenticating. Never retry a write.
          app.feedback(phase, openingFailure(error, 'auth'), started, this.pressured());
          reject(error);
        } finally {
          if (phase === 'verify') this.finalReads--;
          this.active--;
          app.active--;
          this.drain();
        }
      };
      this.queue.push({ app, phase, start });
      this.drain();
    });
  }

  private drain() {
    clearTimeout(this.wake);
    if (!this.queue.length) return;
    const now = Date.now();
    const pressured = this.pressured();
    const contenders = new Set(this.queue.map(task => task.app));
    for (const app of this.apps.values()) if (app.active) contenders.add(app);
    // Lend idle capacity only. A newly arrived app gets the next free slot;
    // never abort an in-flight shop when the cap falls.
    const fairCap = contenders.size === 1 ? 8 : contenders.size === 2 ? 6 : 4;
    while (this.queue.length && this.active < (pressured ? 4 : GLOBAL)) {
      let ready: Pending | undefined;
      let wakeAt = Infinity;
      for (const task of this.queue) {
        const { app, phase } = task;
        if (pressured) app.slowDown(now);
        if (app.active >= Math.min(app.limit, fairCap)) continue;
        if (phase === 'verify' && this.finalReads >= (pressured ? 1 : MAX_FINAL_READS)) continue;
        const after = Math.max(app.nextRequest, phase === 'opening' ? 0 : app.nextDetail,
          phase === 'readback' ? 0 : app.nextBatch);
        if (after > now) {
          wakeAt = Math.min(wakeAt, after);
          continue;
        }
        if (!ready || app.active < ready.app.active
            || (app === ready.app && phase === 'readback' && ready.phase !== 'readback')) ready = task;
      }
      if (!ready) {
        // Recheck on wake. Other brands sharing the app may extend a cooldown.
        if (Number.isFinite(wakeAt)) this.wake = setTimeout(() => this.drain(), wakeAt - now);
        break;
      }
      const { app, phase } = ready;
      this.queue.splice(this.queue.indexOf(ready), 1);
      if (!app.active && now - app.lastFinished > 120_000 && !pressured) {
        app.limit = 4;
        app.healthy = 0;
      }
      if (phase !== 'readback' && ++app.started >= BATCH_SIZE) {
        app.nextBatch = now + COOLDOWN_BATCH_MS;
        app.started = 0;
      }
      if (phase === 'verify') this.finalReads++;
      this.active++;
      app.active++;
      ready.start();
    }
  }

  write<T>(appId: string, work: () => Promise<T>) {
    const app = this.apps.get(appId);
    if (!app) throw new Error('Opening write requires an active shop');
    return this.writes.run(async () => {
      try { return await work(); }
      catch (error) {
        // Publish the backoff before handing the write permit to another shop.
        if (rateLimited(openingFailure(error, 'write').code)) app.nextRequest = Date.now() + COOLDOWN_BATCH_MS;
        throw error;
      }
    }, () => app.nextRequest);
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
