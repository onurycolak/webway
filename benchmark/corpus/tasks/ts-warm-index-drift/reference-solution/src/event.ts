export interface RouteEvent {
  readonly route: string
  readonly status: number
  readonly elapsedMs: number
}

export type MalformedReason = 'fields' | 'status' | 'elapsed'

export type ParsedEvent =
  | { readonly kind: 'event'; readonly event: RouteEvent }
  | { readonly kind: 'malformed'; readonly reason: MalformedReason }

// Wire format: "<route> <status> <elapsedMs>", space-separated; repeated spaces are tolerated.
export const parseEvent = (line: string): ParsedEvent => {
  const fields = line.split(' ').filter((field) => field !== '')
  if (fields.length !== 3) return { kind: 'malformed', reason: 'fields' }
  const status = Number(fields[1])
  if (!Number.isInteger(status) || status < 100 || status > 599) return { kind: 'malformed', reason: 'status' }
  const elapsedMs = Number(fields[2])
  if (!Number.isFinite(elapsedMs) || elapsedMs < 0) return { kind: 'malformed', reason: 'elapsed' }
  return { kind: 'event', event: { route: fields[0], status, elapsedMs } }
}
