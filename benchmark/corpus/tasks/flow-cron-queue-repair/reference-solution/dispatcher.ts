import type { Clock } from './clock.js'
import type { Job, Queue } from './queue.js'
import type { WorkerRegistry } from './registry.js'

export interface DeadLetter {
  readonly job: Job
  readonly reason: 'no_handler' | 'retries_exhausted'
}

export interface DispatcherOptions {
  readonly maxAttempts: number
  readonly retryBaseMs: number
}

const DEFAULT_OPTIONS: DispatcherOptions = { maxAttempts: 3, retryBaseMs: 60_000 }

/** Consumes jobs from the queue and routes each to its registered worker, retrying with backoff. */
export class Dispatcher {
  private readonly letters: DeadLetter[] = []

  constructor(
    private readonly registry: WorkerRegistry,
    private readonly queue: Queue,
    private readonly clock: Clock,
    private readonly options: DispatcherOptions = DEFAULT_OPTIONS,
  ) {}

  attach(): void {
    this.queue.subscribe(async (job) => this.handle(job))
  }

  deadLetters(): readonly DeadLetter[] {
    return this.letters
  }

  private async handle(job: Job): Promise<void> {
    // Workers are registered under the delivery queue key, not the schedule's human name.
    const worker = this.registry.resolve(job.queue)
    if (worker === undefined) {
      this.letters.push({ job, reason: 'no_handler' })
      return
    }
    try {
      await worker(job)
    } catch {
      const nextAttempt = job.attempt + 1
      if (nextAttempt >= this.options.maxAttempts) {
        this.letters.push({ job, reason: 'retries_exhausted' })
        return
      }
      const delay = this.options.retryBaseMs * 2 ** job.attempt
      this.clock.setTimer(delay, async () => {
        await this.queue.push({ ...job, attempt: nextAttempt })
      })
    }
  }
}
