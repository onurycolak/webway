export interface Job {
  /** Human identity of the originating schedule; used for audit trails. */
  readonly name: string
  /** Delivery key: workers are registered under this key. */
  readonly queue: string
  readonly firedAt: number
  readonly attempt: number
}

export type QueueSubscriber = (job: Job) => Promise<void>

export interface Queue {
  push(job: Job): Promise<void>
  subscribe(subscriber: QueueSubscriber): void
}
