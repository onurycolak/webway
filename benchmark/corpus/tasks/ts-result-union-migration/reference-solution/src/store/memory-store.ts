import { Outcome, success, failure } from '../result'
import { CODES } from '../errors'

export class MemoryStore {
  private open = true
  private readonly cells = new Map<string, string | number>()

  close(): void {
    this.open = false
  }

  set(field: string, value: string | number): Outcome<true> {
    if (!this.open) return failure(CODES.STORE_UNAVAILABLE + ': store is closed', true)
    this.cells.set(field, value)
    return success(true)
  }

  get(field: string): Outcome<string | number> {
    if (!this.open) return failure(CODES.STORE_UNAVAILABLE + ': store is closed', true)
    const value = this.cells.get(field)
    if (value === undefined) return failure(CODES.FIELD_UNKNOWN + ': ' + field, false)
    return success(value)
  }

  size(): number {
    return this.cells.size
  }
}
