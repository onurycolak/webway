import { Result, ok, err } from '../result'
import { CODES } from '../errors'
import { RawConfig } from './parse'
import { requiredFields } from '../pipeline/schema'
import { canonicalFieldName } from '../pipeline/normalize'

export const validateConfig = (raw: RawConfig): Result<RawConfig> => {
  const present = new Set(raw.entries.map(([key]) => canonicalFieldName(key)))
  for (const required of requiredFields()) {
    if (!present.has(required)) return err(CODES.FIELD_MISSING + ': ' + required)
  }
  return ok(raw)
}
