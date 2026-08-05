import { test } from 'node:test'
import assert from 'node:assert/strict'
import { validateConfig } from '../src/config/validate'

test('validateConfig rejects a config missing service', () => {
  const valid = validateConfig({ entries: [['region', 'eu']] })
  assert.ok(!valid.ok)
  if (!valid.ok) assert.strictEqual(valid.error, 'FIELD_MISSING: service')
})

test('validateConfig rejects a config missing region', () => {
  const valid = validateConfig({ entries: [['service', 'relay']] })
  assert.ok(!valid.ok)
  if (!valid.ok) assert.strictEqual(valid.error, 'FIELD_MISSING: region')
})

test('validateConfig accepts required fields in any casing or hyphenation', () => {
  const valid = validateConfig({
    entries: [
      ['Service', 'relay'],
      ['REGION', 'eu'],
    ],
  })
  assert.ok(valid.ok)
})

test('validateConfig passes the original entries through', () => {
  const entries: ReadonlyArray<readonly [string, string]> = [
    ['service', 'relay'],
    ['region', 'eu'],
    ['owner', 'core'],
  ]
  const valid = validateConfig({ entries })
  assert.ok(valid.ok)
  if (valid.ok) assert.strictEqual(valid.value.entries, entries)
})
