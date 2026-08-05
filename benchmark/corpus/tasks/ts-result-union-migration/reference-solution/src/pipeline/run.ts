import { Outcome, success, failure } from '../result'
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
): Outcome<PipelineSummary> => {
  const parsed = parseConfig(text)
  if (parsed.kind === 'failure') return parsed
  const padded = { entries: withDefaults(parsed.value.entries) }
  const valid = validateConfig(padded)
  if (valid.kind === 'failure') return valid
  let written = 0
  let audited = 0
  for (const [key, value] of valid.value.entries) {
    const normalized = normalizeEntry(key, value)
    if (normalized.kind === 'failure') return normalized
    const stored = store.set(normalized.value.field, normalized.value.value)
    if (stored.kind === 'failure') {
      return failure(CODES.STORE_WRITE + ': ' + stored.error, stored.retryable)
    }
    written++
    const logged = audit.append('write ' + normalized.value.field)
    if (logged.kind === 'failure') return logged
    audited++
  }
  return success({ written, audited })
}
