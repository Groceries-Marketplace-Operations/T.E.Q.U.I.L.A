import { InjectQueue, Processor, WorkerHost } from '@nestjs/bullmq';
import { Job, Queue } from 'bullmq';
import { AutoOpenProcessor } from './auto-open.processor';
import { OXXO_QUEUE } from './auto-open-scope';

// A separate worker keeps OXXO out of the other countries' brand slots.
// Delegating to the singleton also shares its API budget, cooldowns and guards.
@Processor(OXXO_QUEUE, { concurrency: 1 })
export class AutoOpenOxxoProcessor extends WorkerHost {
  constructor(
    private readonly shared: AutoOpenProcessor,
    @InjectQueue(OXXO_QUEUE) private readonly queue: Queue,
  ) { super(); }

  async process(job: Job<{ executionId: string; brandRunId?: string }>) {
    return this.shared.processQueued(job, this.queue);
  }
}
