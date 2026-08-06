import { parseEvent } from '../event'
import { isFailureStatus } from '../status'

export const countFailures = (lines: readonly string[]): number => {
  let failures = 0
  for (const line of lines) {
    const parsed = parseEvent(line)
    if (parsed === null) continue
    if (isFailureStatus(parsed.status)) failures++
  }
  return failures
}

export const errorRate = (lines: readonly string[]): number => {
  let events = 0
  let failures = 0
  for (const line of lines) {
    const parsed = parseEvent(line)
    if (parsed === null) continue
    events++
    if (isFailureStatus(parsed.status)) failures++
  }
  return events === 0 ? 0 : failures / events
}
