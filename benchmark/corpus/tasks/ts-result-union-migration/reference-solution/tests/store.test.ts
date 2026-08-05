import { test } from 'node:test'
import assert from 'node:assert/strict'
import { MemoryStore } from '../src/store/memory-store'
import { AuditLog, AUDIT_CAPACITY } from '../src/store/audit-log'

test('store set and get round-trip', () => {
  const store = new MemoryStore()
  const stored = store.set('service', 'relay')
  assert.ok(stored.kind === 'success')
  const fetched = store.get('service')
  assert.ok(fetched.kind === 'success')
  if (fetched.kind === 'success') assert.strictEqual(fetched.value, 'relay')
})

test('store get of an unknown field fails', () => {
  const store = new MemoryStore()
  const fetched = store.get('missing')
  assert.ok(fetched.kind === 'failure')
  if (fetched.kind === 'failure') {
    assert.strictEqual(fetched.error, 'FIELD_UNKNOWN: missing')
    assert.strictEqual(fetched.retryable, false)
  }
})

test('closed store rejects writes', () => {
  const store = new MemoryStore()
  store.close()
  const stored = store.set('service', 'relay')
  assert.ok(stored.kind === 'failure')
  if (stored.kind === 'failure') {
    assert.ok(stored.error.startsWith('STORE_UNAVAILABLE: '))
    assert.strictEqual(stored.retryable, true)
  }
})

test('closed store rejects reads', () => {
  const store = new MemoryStore()
  store.close()
  const fetched = store.get('service')
  assert.ok(fetched.kind === 'failure')
  if (fetched.kind === 'failure') {
    assert.ok(fetched.error.startsWith('STORE_UNAVAILABLE: '))
    assert.strictEqual(fetched.retryable, true)
  }
})

test('audit log append reports the running count', () => {
  const audit = new AuditLog()
  const first = audit.append('write service')
  assert.ok(first.kind === 'success')
  if (first.kind === 'success') assert.strictEqual(first.value, 1)
  const second = audit.append('write region')
  assert.ok(second.kind === 'success')
  if (second.kind === 'success') assert.strictEqual(second.value, 2)
})

test('audit log rejects appends beyond capacity', () => {
  const audit = new AuditLog()
  for (let index = 0; index < AUDIT_CAPACITY; index++) {
    assert.ok(audit.append('write ' + index).kind === 'success')
  }
  const overflow = audit.append('write overflow')
  assert.ok(overflow.kind === 'failure')
  if (overflow.kind === 'failure') {
    assert.ok(overflow.error.startsWith('QUEUE_FULL: '))
    assert.strictEqual(overflow.retryable, true)
  }
})
