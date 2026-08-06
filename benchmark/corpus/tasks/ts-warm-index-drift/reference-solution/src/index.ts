import { RouteEvent, parseEvent } from './event'

export { MalformedReason, ParsedEvent, RouteEvent, parseEvent } from './event'
export { BatchResult, ingestBatch } from './ingest/batch'
export { meanLatency, maxLatency } from './stats/latency'
export { countFailures, errorRate } from './stats/errors'
export { slowRoutes } from './alert/slow'
export { renderTable } from './report/table'

// Convenience for callers that only want the well-formed events.
export const parseAll = (lines: readonly string[]): readonly RouteEvent[] => {
  const events: RouteEvent[] = []
  for (const line of lines) {
    const parsed = parseEvent(line)
    if (parsed.kind === 'event') events.push(parsed.event)
  }
  return events
}
