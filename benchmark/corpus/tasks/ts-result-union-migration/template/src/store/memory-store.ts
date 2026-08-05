import { Result, ok, err } from '../result'
import { CODES } from '../errors'

export class MemoryStore {
  private open = true
  private readonly cells = new Map<string, string | number>()

  close(): void {
    this.open = false
  }

  set(field: string, value: string | number): Result<true> {
    if (!this.open) return err(CODES.STORE_UNAVAILABLE + ': store is closed')
    this.cells.set(field, value)
    return ok(true)
  }

  get(field: string): Result<string | number> {
    if (!this.open) return err(CODES.STORE_UNAVAILABLE + ': store is closed')
    const value = this.cells.get(field)
    if (value === undefined) return err(CODES.FIELD_UNKNOWN + ': ' + field)
    return ok(value)
  }

  size(): number {
    return this.cells.size
  }
}
