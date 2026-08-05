import { test } from 'node:test'
import assert from 'node:assert/strict'
import { MemoryStore } from '../src/store/memory-store'
import { AuditLog, AUDIT_CAPACITY } from '../src/store/audit-log'

test('store set and get round-trip', () => {
  const store = new MemoryStore()
  const stored = store.set('service', 'relay')
  assert.ok(stored.ok)
  const fetched = store.get('service')
  assert.ok(fetched.ok)
  if (fetched.ok) assert.strictEqual(fetched.value, 'relay')
})

test('store get of an unknown field fails', () => {
  const store = new MemoryStore()
  const fetched = store.get('missing')
  assert.ok(!fetched.ok)
  if (!fetched.ok) assert.strictEqual(fetched.error, 'FIELD_UNKNOWN: missing')
})

test('closed store rejects writes', () => {
  const store = new MemoryStore()
  store.close()
  const stored = store.set('service', 'relay')
  assert.ok(!stored.ok)
  if (!stored.ok) assert.ok(stored.error.startsWith('STORE_UNAVAILABLE: '))
})

test('closed store rejects reads', () => {
  const store = new MemoryStore()
  store.close()
  const fetched = store.get('service')
  assert.ok(!fetched.ok)
  if (!fetched.ok) assert.ok(fetched.error.startsWith('STORE_UNAVAILABLE: '))
})

test('audit log append reports the running count', () => {
  const audit = new AuditLog()
  const first = audit.append('write service')
  assert.ok(first.ok)
  if (first.ok) assert.strictEqual(first.value, 1)
  const second = audit.append('write region')
  assert.ok(second.ok)
  if (second.ok) assert.strictEqual(second.value, 2)
})

test('audit log rejects appends beyond capacity', () => {
  const audit = new AuditLog()
  for (let index = 0; index < AUDIT_CAPACITY; index++) {
    assert.ok(audit.append('write ' + index).ok)
  }
  const overflow = audit.append('write overflow')
  assert.ok(!overflow.ok)
  if (!overflow.ok) assert.ok(overflow.error.startsWith('QUEUE_FULL: '))
})
