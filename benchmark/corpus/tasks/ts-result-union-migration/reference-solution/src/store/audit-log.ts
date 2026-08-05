import { Outcome, success, failure } from '../result'
import { CODES } from '../errors'

export const AUDIT_CAPACITY = 16

export class AuditLog {
  private readonly lines: string[] = []

  append(line: string): Outcome<number> {
    if (this.lines.length >= AUDIT_CAPACITY) {
      return failure(CODES.QUEUE_FULL + ': audit log is full', true)
    }
    this.lines.push(line)
    return success(this.lines.length)
  }

  entries(): readonly string[] {
    return this.lines
  }
}
