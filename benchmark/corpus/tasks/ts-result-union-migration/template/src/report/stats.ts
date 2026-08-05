import { Result, isOk, isErr } from '../result'
import { clamp, mean } from '../util/math'

export interface BatchStats {
  readonly okCount: number
  readonly errCount: number
  readonly meanErrorLength: number
}

export const summarize = <T>(results: ReadonlyArray<Result<T>>): BatchStats => {
  const errors = results.filter(isErr).map((result) => result.error)
  return {
    okCount: results.filter(isOk).length,
    errCount: errors.length,
    meanErrorLength: clamp(mean(errors.map((message) => message.length)), 0, 200),
  }
}
