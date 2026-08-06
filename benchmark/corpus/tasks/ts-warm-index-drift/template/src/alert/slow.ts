import { parseEvent } from '../event'

// A route is slow when any of its events exceeds the threshold strictly.
export const slowRoutes = (lines: readonly string[], thresholdMs: number): readonly string[] => {
  const routes: string[] = []
  for (const line of lines) {
    const parsed = parseEvent(line)
    if (parsed === null) continue
    if (parsed.elapsedMs <= thresholdMs) continue
    if (!routes.includes(parsed.route)) routes.push(parsed.route)
  }
  return routes
}
