export type TimerFn = () => void | Promise<void>

// Time is always injected: production wraps real timers, tests wire in a fake.
export interface Clock {
  now(): number
  setTimer(delayMs: number, fn: TimerFn): number
  clearTimer(id: number): void
}
