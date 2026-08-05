import type { Job } from './queue.js'

export type Worker = (job: Job) => Promise<void>

/** Maps queue keys to the worker that consumes jobs delivered on that key. */
export class WorkerRegistry {
  private readonly workers = new Map<string, Worker>()

  register(queueKey: string, worker: Worker): void {
    if (this.workers.has(queueKey)) throw new Error('duplicate worker registration: ' + queueKey)
    this.workers.set(queueKey, worker)
  }

  resolve(queueKey: string): Worker | undefined {
    return this.workers.get(queueKey)
  }
}
