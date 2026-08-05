import { Outcome, success, failure } from '../result'
import { CODES } from '../errors'
import { ruleFor } from './schema'

export interface NormalizedEntry {
  readonly field: string
  readonly value: string | number
}

export const canonicalFieldName = (raw: string): string =>
  raw.trim().toLowerCase().split('-').join('_')

export const normalizeEntry = (rawName: string, rawValue: string): Outcome<NormalizedEntry> => {
  const rule = ruleFor(rawName)
  if (rule.kind === 'failure') return rule
  if (rule.value.kind === 'number') {
    const numeric = Number(rawValue.trim())
    if (!Number.isFinite(numeric)) {
      return failure(CODES.FIELD_VALUE + ': ' + rule.value.name + ' must be numeric', false)
    }
    return success({ field: rule.value.name, value: numeric })
  }
  return success({ field: rule.value.name, value: rawValue.trim() })
}
