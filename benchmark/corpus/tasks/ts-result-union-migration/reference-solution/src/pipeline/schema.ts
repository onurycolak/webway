import { Outcome, success, failure } from '../result'
import { CODES } from '../errors'
import { canonicalFieldName } from './normalize'

export interface FieldRule {
  readonly name: string
  readonly required: boolean
  readonly kind: 'text' | 'number'
}

const RULES: readonly FieldRule[] = [
  { name: 'service', required: true, kind: 'text' },
  { name: 'region', required: true, kind: 'text' },
  { name: 'replicas', required: false, kind: 'number' },
  { name: 'owner', required: false, kind: 'text' },
]

export const ruleFor = (rawName: string): Outcome<FieldRule> => {
  const name = canonicalFieldName(rawName)
  const rule = RULES.find((candidate) => candidate.name === name)
  if (rule === undefined) return failure(CODES.FIELD_UNKNOWN + ': ' + name, false)
  return success(rule)
}

export const requiredFields = (): readonly string[] =>
  RULES.filter((rule) => rule.required).map((rule) => rule.name)
