import { test } from 'node:test'
import assert from 'node:assert/strict'
import { parseConfig } from '../src/config/parse'

test('parseConfig rejects empty text', () => {
  const parsed = parseConfig('   \n  ')
  assert.ok(!parsed.ok)
  if (!parsed.ok) assert.ok(parsed.error.startsWith('CONFIG_EMPTY: '))
})

test('parseConfig rejects a line without key=value', () => {
  const parsed = parseConfig('service=relay\nnonsense line\n')
  assert.ok(!parsed.ok)
  if (!parsed.ok) assert.ok(parsed.error.startsWith('CONFIG_SYNTAX: line 2'))
})

test('parseConfig keeps entry order and raw values', () => {
  const parsed = parseConfig('service=relay\nregion= eu \n')
  assert.ok(parsed.ok)
  if (parsed.ok) {
    assert.deepStrictEqual(parsed.value.entries, [
      ['service', 'relay'],
      ['region', ' eu '],
    ])
  }
})

test('parseConfig skips blank lines', () => {
  const parsed = parseConfig('\nservice=relay\n\nregion=eu\n\n')
  assert.ok(parsed.ok)
  if (parsed.ok) assert.strictEqual(parsed.value.entries.length, 2)
})

test('parseConfig accepts values containing equals signs', () => {
  const parsed = parseConfig('owner=team=platform\nservice=relay\nregion=eu')
  assert.ok(parsed.ok)
  if (parsed.ok) assert.deepStrictEqual(parsed.value.entries[0], ['owner', 'team=platform'])
})
