import type { Outcome } from '../result'
import type { NormalizedEntry } from '../pipeline/normalize'

export interface EntryHandler {
  readonly name: string
  handle(entry: NormalizedEntry): Outcome<true>
}

export type HandlerMap = Readonly<Record<string, EntryHandler>>
