import { Outcome, success, failure } from '../result'
import { CODES } from '../errors'
import { RawConfig } from './parse'
import { requiredFields } from '../pipeline/schema'
import { canonicalFieldName } from '../pipeline/normalize'

export const validateConfig = (raw: RawConfig): Outcome<RawConfig> => {
  const present = new Set(raw.entries.map(([key]) => canonicalFieldName(key)))
  for (const required of requiredFields()) {
    if (!present.has(required)) return failure(CODES.FIELD_MISSING + ': ' + required, false)
  }
  return success(raw)
}
