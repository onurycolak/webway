import { Result, ok, err } from '../result'
import { CODES } from '../errors'
import { FakeClock, skewExceeded } from './clock'
import { JobQueue } from './queue'

export const scheduleJob = (
  queue: JobQueue,
  clock: FakeClock,
  requestedAt: number,
  name: string,
): Result<string> => {
  const trimmed = name.trim()
  if (trimmed.length === 0) return err(CODES.JOB_NAME + ': job name is empty')
  if (skewExceeded(clock.read(), requestedAt)) {
    return err(CODES.CLOCK_SKEW + ': request timestamp is too far from clock')
  }
  const seat = queue.enqueue(trimmed)
  if (!seat.ok) return seat
  return ok(trimmed + '#' + seat.value)
}
