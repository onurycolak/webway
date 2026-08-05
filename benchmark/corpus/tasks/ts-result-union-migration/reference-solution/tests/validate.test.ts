import { test } from 'node:test'
import assert from 'node:assert/strict'
import { validateConfig } from '../src/config/validate'

test('validateConfig rejects a config missing service', () => {
  const valid = validateConfig({ entries: [['region', 'eu']] })
  assert.ok(valid.kind === 'failure')
  if (valid.kind === 'failure') {
    assert.strictEqual(valid.error, 'FIELD_MISSING: service')
    assert.strictEqual(valid.retryable, false)
  }
})

test('validateConfig rejects a config missing region', () => {
  const valid = validateConfig({ entries: [['service', 'relay']] })
  assert.ok(valid.kind === 'failure')
  if (valid.kind === 'failure') {
    assert.strictEqual(valid.error, 'FIELD_MISSING: region')
    assert.strictEqual(valid.retryable, false)
  }
})

test('validateConfig accepts required fields in any casing or hyphenation', () => {
  const valid = validateConfig({
    entries: [
      ['Service', 'relay'],
      ['REGION', 'eu'],
    ],
  })
  assert.ok(valid.kind === 'success')
})

test('validateConfig passes the original entries through', () => {
  const entries: ReadonlyArray<readonly [string, string]> = [
    ['service', 'relay'],
    ['region', 'eu'],
    ['owner', 'core'],
  ]
  const valid = validateConfig({ entries })
  assert.ok(valid.kind === 'success')
  if (valid.kind === 'success') assert.strictEqual(valid.value.entries, entries)
})
