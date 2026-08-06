import { RouteEvent, parseEvent } from '../event'

export interface BatchResult {
  readonly events: readonly RouteEvent[]
  readonly dropped: number
}

export const ingestBatch = (lines: readonly string[]): BatchResult => {
  const events: RouteEvent[] = []
  let dropped = 0
  for (const line of lines) {
    const parsed = parseEvent(line)
    if (parsed === null) dropped++
    else events.push(parsed)
  }
  return { events, dropped }
}
