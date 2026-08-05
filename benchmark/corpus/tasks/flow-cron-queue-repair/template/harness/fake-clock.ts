import type { Clock, TimerFn } from '../src/clock.js'

interface PendingTimer {
  readonly id: number
  readonly at: number
  readonly fn: TimerFn
}

/**
 * TEST HARNESS (frozen): deterministic manual clock. Timers fire only inside
 * advanceTo/advanceBy, strictly in due order; async timer work is awaited.
 */
export class FakeClock implements Clock {
  private current: number
  private nextId = 1
  private timers: PendingTimer[] = []

  constructor(startMs: number) {
    this.current = startMs
  }

  now(): number {
    return this.current
  }

  setTimer(delayMs: number, fn: TimerFn): number {
    if (delayMs < 0) throw new Error('negative timer delay')
    const id = this.nextId
    this.nextId += 1
    this.timers.push({ id, at: this.current + delayMs, fn })
    return id
  }

  clearTimer(id: number): void {
    this.timers = this.timers.filter((timer) => timer.id !== id)
  }

  async advanceTo(targetMs: number): Promise<void> {
    if (targetMs < this.current) throw new Error('cannot advance backwards')
    for (;;) {
      const due = this.timers
        .filter((timer) => timer.at <= targetMs)
        .sort((a, b) => a.at - b.at || a.id - b.id)[0]
      if (due === undefined) break
      this.timers = this.timers.filter((timer) => timer.id !== due.id)
      this.current = due.at
      await due.fn()
    }
    this.current = targetMs
  }

  async advanceBy(deltaMs: number): Promise<void> {
    await this.advanceTo(this.current + deltaMs)
  }
}
