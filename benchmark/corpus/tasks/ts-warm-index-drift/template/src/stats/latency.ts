import { parseEvent } from '../event'

export const meanLatency = (lines: readonly string[]): number => {
  let total = 0
  let count = 0
  for (const line of lines) {
    const parsed = parseEvent(line)
    if (parsed === null) continue
    total += parsed.elapsedMs
    count++
  }
  return count === 0 ? 0 : total / count
}

export const maxLatency = (lines: readonly string[]): number => {
  let slowest = 0
  for (const line of lines) {
    const parsed = parseEvent(line)
    if (parsed === null) continue
    if (parsed.elapsedMs > slowest) slowest = parsed.elapsedMs
  }
  return slowest
}
