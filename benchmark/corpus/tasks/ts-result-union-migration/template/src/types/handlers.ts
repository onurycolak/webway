import type { Result } from '../result'
import type { NormalizedEntry } from '../pipeline/normalize'

export interface EntryHandler {
  readonly name: string
  handle(entry: NormalizedEntry): Result<true>
}

export type HandlerMap = Readonly<Record<string, EntryHandler>>
