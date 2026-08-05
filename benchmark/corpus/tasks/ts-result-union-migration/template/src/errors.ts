export const CODES = {
  CONFIG_EMPTY: 'CONFIG_EMPTY',
  CONFIG_SYNTAX: 'CONFIG_SYNTAX',
  FIELD_MISSING: 'FIELD_MISSING',
  FIELD_UNKNOWN: 'FIELD_UNKNOWN',
  FIELD_VALUE: 'FIELD_VALUE',
  STORE_UNAVAILABLE: 'STORE_UNAVAILABLE',
  STORE_WRITE: 'STORE_WRITE',
  QUEUE_FULL: 'QUEUE_FULL',
  CLOCK_SKEW: 'CLOCK_SKEW',
  JOB_NAME: 'JOB_NAME',
} as const

export type ErrorCode = (typeof CODES)[keyof typeof CODES]

// Transient conditions: retrying the same call later may succeed.
export const TRANSIENT_CODES: readonly string[] = [
  CODES.STORE_UNAVAILABLE,
  CODES.QUEUE_FULL,
  CODES.CLOCK_SKEW,
]

export const isTransient = (code: string): boolean => TRANSIENT_CODES.includes(code)

// Error messages are formatted as 'CODE: description'.
export const codeOf = (message: string): string => {
  const separator = message.indexOf(':')
  return separator === -1 ? '' : message.slice(0, separator)
}
