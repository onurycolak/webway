import { Outcome, isSuccess, isFailure } from '../result'
import { clamp, mean } from '../util/math'

export interface BatchStats {
  readonly successCount: number
  readonly failureCount: number
  readonly retryableCount: number
  readonly meanErrorLength: number
}

export const summarize = <T>(outcomes: ReadonlyArray<Outcome<T>>): BatchStats => {
  const failures = outcomes.filter(isFailure)
  return {
    successCount: outcomes.filter(isSuccess).length,
    failureCount: failures.length,
    retryableCount: failures.filter((entry) => entry.retryable).length,
    meanErrorLength: clamp(mean(failures.map((entry) => entry.error.length)), 0, 200),
  }
}
