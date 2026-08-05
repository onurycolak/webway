import { Result, ok, err } from '../result'
import { CODES } from '../errors'
import { parseConfig } from '../config/parse'
import { withDefaults } from '../config/defaults'
import { validateConfig } from '../config/validate'
import { normalizeEntry } from './normalize'
import { MemoryStore } from '../store/memory-store'
import { AuditLog } from '../store/audit-log'

export interface PipelineSummary {
  readonly written: number
  readonly audited: number
}

export const runPipeline = (
  text: string,
  store: MemoryStore,
  audit: AuditLog,
): Result<PipelineSummary> => {
  const parsed = parseConfig(text)
  if (!parsed.ok) return parsed
  const padded = { entries: withDefaults(parsed.value.entries) }
  const valid = validateConfig(padded)
  if (!valid.ok) return valid
  let written = 0
  let audited = 0
  for (const [key, value] of valid.value.entries) {
    const normalized = normalizeEntry(key, value)
    if (!normalized.ok) return normalized
    const stored = store.set(normalized.value.field, normalized.value.value)
    if (!stored.ok) return err(CODES.STORE_WRITE + ': ' + stored.error)
    written++
    const logged = audit.append('write ' + normalized.value.field)
    if (!logged.ok) return logged
    audited++
  }
  return ok({ written, audited })
}
