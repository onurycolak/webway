export type CronField = { kind: 'any' } | { kind: 'step'; step: number } | { kind: 'list'; values: number[] }

export interface CronSpec {
  readonly minute: CronField
  readonly hour: CronField
  readonly dayOfMonth: CronField
  readonly month: CronField
  readonly dayOfWeek: CronField
}

const FIELD_RANGES: ReadonlyArray<readonly [number, number]> = [
  [0, 59],
  [0, 23],
  [1, 31],
  [1, 12],
  [0, 6],
]

const parseNumber = (raw: string, min: number, max: number): number => {
  if (raw.length === 0) throw new Error('empty cron field segment')
  for (const char of raw) if (!'0123456789'.includes(char)) throw new Error('non-numeric cron segment: ' + raw)
  const value = Number(raw)
  if (value < min || value > max) throw new Error('cron segment out of range: ' + raw)
  return value
}

const parseField = (raw: string, min: number, max: number): CronField => {
  if (raw === '*') return { kind: 'any' }
  if (raw.startsWith('*/')) return { kind: 'step', step: parseNumber(raw.slice(2), 1, max) }
  return { kind: 'list', values: raw.split(',').map((part) => parseNumber(part, min, max)) }
}

export const parseCron = (expression: string): CronSpec => {
  const fields = expression.split(' ').filter((part) => part.length > 0)
  if (fields.length !== 5) throw new Error('cron expression must have exactly 5 fields: ' + expression)
  const parsed = fields.map((field, index) => parseField(field, FIELD_RANGES[index][0], FIELD_RANGES[index][1]))
  return { minute: parsed[0], hour: parsed[1], dayOfMonth: parsed[2], month: parsed[3], dayOfWeek: parsed[4] }
}

const matches = (field: CronField, value: number): boolean => {
  if (field.kind === 'any') return true
  if (field.kind === 'step') return value % field.step === 0
  return field.values.includes(value)
}

const MINUTE_MS = 60_000
const DAY_MS = 86_400_000
// Any satisfiable day-of-month/month pair recurs within one leap cycle, so the search is bounded.
const HORIZON_DAYS = 366 * 4 + 2

/**
 * Next fire time strictly after fromMs, in UTC, or null when the spec can never fire
 * within the horizon. Day-of-month and day-of-week must both match (simplified vs POSIX or-rule).
 */
export const nextFireAt = (spec: CronSpec, fromMs: number): number | null => {
  const startMinute = Math.floor(fromMs / MINUTE_MS) * MINUTE_MS + MINUTE_MS
  const startDay = Math.floor(startMinute / DAY_MS) * DAY_MS
  for (let day = 0; day <= HORIZON_DAYS; day++) {
    const dayStart = startDay + day * DAY_MS
    const date = new Date(dayStart)
    if (!matches(spec.month, date.getUTCMonth() + 1)) continue
    if (!matches(spec.dayOfMonth, date.getUTCDate())) continue
    if (!matches(spec.dayOfWeek, date.getUTCDay())) continue
    for (let minuteOfDay = 0; minuteOfDay < 1440; minuteOfDay++) {
      const at = dayStart + minuteOfDay * MINUTE_MS
      if (at < startMinute) continue
      if (!matches(spec.hour, Math.floor(minuteOfDay / 60))) continue
      if (!matches(spec.minute, minuteOfDay % 60)) continue
      return at
    }
  }
  return null
}
