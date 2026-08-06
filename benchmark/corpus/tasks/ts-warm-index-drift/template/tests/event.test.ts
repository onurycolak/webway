import { test } from 'node:test'
import assert from 'node:assert/strict'
import { parseEvent } from '../src/event'

test('parses a well-formed line', () => {
  assert.deepStrictEqual(parseEvent('api/users 200 12'), { route: 'api/users', status: 200, elapsedMs: 12 })
})

test('tolerates repeated spaces between fields', () => {
  assert.deepStrictEqual(parseEvent(' api/users  200   12 '), { route: 'api/users', status: 200, elapsedMs: 12 })
})

test('rejects a line without exactly three fields', () => {
  assert.strictEqual(parseEvent('api/users 200'), null)
  assert.strictEqual(parseEvent('api/users 200 12 extra'), null)
})

test('rejects an empty line', () => {
  assert.strictEqual(parseEvent(''), null)
})

test('rejects a non-integer status', () => {
  assert.strictEqual(parseEvent('api/users 2.5 12'), null)
  assert.strictEqual(parseEvent('api/users abc 12'), null)
})

test('rejects a status outside 100..599', () => {
  assert.strictEqual(parseEvent('api/users 99 12'), null)
  assert.strictEqual(parseEvent('api/users 600 12'), null)
})

test('accepts boundary statuses', () => {
  assert.deepStrictEqual(parseEvent('a 100 0'), { route: 'a', status: 100, elapsedMs: 0 })
  assert.deepStrictEqual(parseEvent('a 599 1.5'), { route: 'a', status: 599, elapsedMs: 1.5 })
})

test('rejects a negative or non-numeric elapsed field', () => {
  assert.strictEqual(parseEvent('api/users 200 -1'), null)
  assert.strictEqual(parseEvent('api/users 200 fast'), null)
})
