import { Outcome, success, failure } from '../result'
import { CODES } from '../errors'
import { FakeClock, skewExceeded } from './clock'
import { JobQueue } from './queue'

export const scheduleJob = (
  queue: JobQueue,
  clock: FakeClock,
  requestedAt: number,
  name: string,
): Outcome<string> => {
  const trimmed = name.trim()
  if (trimmed.length === 0) return failure(CODES.JOB_NAME + ': job name is empty', false)
  if (skewExceeded(clock.read(), requestedAt)) {
    return failure(CODES.CLOCK_SKEW + ': request timestamp is too far from clock', true)
  }
  const seat = queue.enqueue(trimmed)
  if (seat.kind === 'failure') return seat
  return success(trimmed + '#' + seat.value)
}
