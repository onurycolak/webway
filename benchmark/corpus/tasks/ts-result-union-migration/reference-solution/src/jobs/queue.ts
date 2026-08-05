import { Outcome, success, failure } from '../result'
import { CODES } from '../errors'

export const QUEUE_CAPACITY = 4

export class JobQueue {
  private readonly jobs: string[] = []

  enqueue(name: string): Outcome<number> {
    if (this.jobs.length >= QUEUE_CAPACITY) {
      return failure(CODES.QUEUE_FULL + ': job queue is full', true)
    }
    this.jobs.push(name)
    return success(this.jobs.length)
  }

  drain(): readonly string[] {
    const drained = [...this.jobs]
    this.jobs.length = 0
    return drained
  }
}
