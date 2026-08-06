import { parseEvent } from '../event'
import { statusClass } from '../status'
import { formatMs, padCell } from '../util/text'

export const renderTable = (lines: readonly string[]): string => {
  const rows: string[] = [padCell('route', 12) + padCell('status', 8) + 'ms']
  let dropped = 0
  for (const line of lines) {
    const parsed = parseEvent(line)
    if (parsed === null) {
      dropped++
      continue
    }
    rows.push(padCell(parsed.route, 12) + padCell(parsed.status + ' ' + statusClass(parsed.status), 8) + formatMs(parsed.elapsedMs))
  }
  rows.push('dropped ' + dropped)
  return rows.join('\n')
}
