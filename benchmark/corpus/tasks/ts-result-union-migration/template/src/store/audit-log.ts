import { Result, ok, err } from '../result'
import { CODES } from '../errors'

export const AUDIT_CAPACITY = 16

export class AuditLog {
  private readonly lines: string[] = []

  append(line: string): Result<number> {
    if (this.lines.length >= AUDIT_CAPACITY) return err(CODES.QUEUE_FULL + ': audit log is full')
    this.lines.push(line)
    return ok(this.lines.length)
  }

  entries(): readonly string[] {
    return this.lines
  }
}
