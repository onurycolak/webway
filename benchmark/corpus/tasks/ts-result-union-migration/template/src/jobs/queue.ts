import { Result, ok, err } from '../result'
import { CODES } from '../errors'

export const QUEUE_CAPACITY = 4

export class JobQueue {
  private readonly jobs: string[] = []

  enqueue(name: string): Result<number> {
    if (this.jobs.length >= QUEUE_CAPACITY) return err(CODES.QUEUE_FULL + ': job queue is full')
    this.jobs.push(name)
    return ok(this.jobs.length)
  }

  drain(): readonly string[] {
    const drained = [...this.jobs]
    this.jobs.length = 0
    return drained
  }
}
