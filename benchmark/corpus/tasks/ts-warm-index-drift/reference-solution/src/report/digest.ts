import { parseEvent } from '../event'

// Digest window: the DIGEST_TOP busiest routes, ties broken by route name.
export const DIGEST_TOP = 1

export const renderDigest = (lines: readonly string[]): string => {
  const counts = new Map<string, number>()
  let events = 0
  let dropped = 0
  for (const line of lines) {
    const parsed = parseEvent(line)
    if (parsed.kind === 'malformed') {
      dropped++
      continue
    }
    events++
    counts.set(parsed.event.route, (counts.get(parsed.event.route) ?? 0) + 1)
  }
  const ranked = [...counts.entries()].sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1))
  const top = ranked.slice(0, DIGEST_TOP).map(([route, count]) => route + ' (' + count + 'x)')
  const head = 'digest: ' + events + ' events, dropped ' + dropped
  return top.length === 0 ? head : head + ', top ' + top.join(', ')
}
