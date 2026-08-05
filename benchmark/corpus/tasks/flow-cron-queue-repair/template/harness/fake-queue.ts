import type { Job, Queue, QueueSubscriber } from '../src/queue.js'

/**
 * TEST HARNESS (frozen): in-memory queue with synchronous, awaited fan-out.
 * Keeps a complete push log so tests can assert on everything that was enqueued.
 */
export class FakeQueue implements Queue {
  private readonly subscribers: QueueSubscriber[] = []
  private readonly log: Job[] = []

  async push(job: Job): Promise<void> {
    this.log.push(job)
    for (const subscriber of this.subscribers) await subscriber(job)
  }

  subscribe(subscriber: QueueSubscriber): void {
    this.subscribers.push(subscriber)
  }

  pushed(): readonly Job[] {
    return this.log
  }
}
