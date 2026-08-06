export interface RouteEvent {
  readonly route: string
  readonly status: number
  readonly elapsedMs: number
}

// Wire format: "<route> <status> <elapsedMs>", space-separated; repeated spaces are tolerated.
export const parseEvent = (line: string): RouteEvent | null => {
  const fields = line.split(' ').filter((field) => field !== '')
  if (fields.length !== 3) return null
  const status = Number(fields[1])
  if (!Number.isInteger(status) || status < 100 || status > 599) return null
  const elapsedMs = Number(fields[2])
  if (!Number.isFinite(elapsedMs) || elapsedMs < 0) return null
  return { route: fields[0], status, elapsedMs }
}
