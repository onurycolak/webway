import { test } from 'node:test'
import assert from 'node:assert/strict'
import { runPipeline } from '../src/pipeline/run'
import { normalizeEntry, canonicalFieldName } from '../src/pipeline/normalize'
import { ruleFor } from '../src/pipeline/schema'
import { MemoryStore } from '../src/store/memory-store'
import { AuditLog, AUDIT_CAPACITY } from '../src/store/audit-log'

const GOOD_CONFIG = 'service=relay\nregion=eu\n'

test('runPipeline writes entries plus the replicas default', () => {
  const store = new MemoryStore()
  const audit = new AuditLog()
  const summary = runPipeline(GOOD_CONFIG, store, audit)
  assert.ok(summary.ok)
  if (summary.ok) assert.deepStrictEqual(summary.value, { written: 3, audited: 3 })
  assert.strictEqual(store.size(), 3)
  assert.strictEqual(audit.entries().length, 3)
})

test('runPipeline forwards parse failures', () => {
  const summary = runPipeline('', new MemoryStore(), new AuditLog())
  assert.ok(!summary.ok)
  if (!summary.ok) assert.ok(summary.error.startsWith('CONFIG_EMPTY: '))
})

test('runPipeline rejects unknown fields', () => {
  const summary = runPipeline(GOOD_CONFIG + 'mystery=1\n', new MemoryStore(), new AuditLog())
  assert.ok(!summary.ok)
  if (!summary.ok) assert.strictEqual(summary.error, 'FIELD_UNKNOWN: mystery')
})

test('runPipeline rejects non-numeric replicas', () => {
  const summary = runPipeline(GOOD_CONFIG + 'replicas=lots\n', new MemoryStore(), new AuditLog())
  assert.ok(!summary.ok)
  if (!summary.ok) assert.strictEqual(summary.error, 'FIELD_VALUE: replicas must be numeric')
})

test('runPipeline wraps store write failures', () => {
  const store = new MemoryStore()
  store.close()
  const summary = runPipeline(GOOD_CONFIG, store, new AuditLog())
  assert.ok(!summary.ok)
  if (!summary.ok) assert.ok(summary.error.startsWith('STORE_WRITE: STORE_UNAVAILABLE: '))
})

test('runPipeline forwards audit overflow failures', () => {
  const audit = new AuditLog()
  for (let index = 0; index < AUDIT_CAPACITY; index++) {
    assert.ok(audit.append('warm ' + index).ok)
  }
  const summary = runPipeline(GOOD_CONFIG, new MemoryStore(), audit)
  assert.ok(!summary.ok)
  if (!summary.ok) assert.ok(summary.error.startsWith('QUEUE_FULL: '))
})

test('schema and normalize agree on canonical field names', () => {
  assert.strictEqual(canonicalFieldName(' Owner-Team '), 'owner_team')
  const rule = ruleFor('REPLICAS')
  assert.ok(rule.ok)
  if (rule.ok) assert.strictEqual(rule.value.kind, 'number')
  const normalized = normalizeEntry('Replicas', ' 3 ')
  assert.ok(normalized.ok)
  if (normalized.ok) assert.deepStrictEqual(normalized.value, { field: 'replicas', value: 3 })
})
