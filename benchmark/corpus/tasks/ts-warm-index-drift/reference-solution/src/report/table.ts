import { parseEvent } from '../event'
import { statusClass } from '../status'
import { formatMs, padCell } from '../util/text'

export const renderTable = (lines: readonly string[]): string => {
  const rows: string[] = [padCell('route', 12) + padCell('status', 8) + 'ms']
  let dropped = 0
  for (const line of lines) {
    const parsed = parseEvent(line)
    if (parsed.kind === 'malformed') {
      dropped++
      continue
    }
    const { route, status, elapsedMs } = parsed.event
    rows.push(padCell(route, 12) + padCell(status + ' ' + statusClass(status), 8) + formatMs(elapsedMs))
  }
  rows.push('dropped ' + dropped)
  return rows.join('\n')
}
