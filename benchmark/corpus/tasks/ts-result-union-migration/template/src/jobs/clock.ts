export const MAX_SKEW_MS = 500

export class FakeClock {
  private now: number

  constructor(start = 0) {
    this.now = start
  }

  tick(ms: number): void {
    this.now += ms
  }

  read(): number {
    return this.now
  }
}

export const skewExceeded = (a: number, b: number): boolean =>
  (a > b ? a - b : b - a) > MAX_SKEW_MS
