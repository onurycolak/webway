import { MalformedReason, RouteEvent, parseEvent } from '../event'

export interface BatchResult {
  readonly events: readonly RouteEvent[]
  readonly dropped: readonly MalformedReason[]
}

export const ingestBatch = (lines: readonly string[]): BatchResult => {
  const events: RouteEvent[] = []
  const dropped: MalformedReason[] = []
  for (const line of lines) {
    const parsed = parseEvent(line)
    if (parsed.kind === 'malformed') dropped.push(parsed.reason)
    else events.push(parsed.event)
  }
  return { events, dropped }
}
