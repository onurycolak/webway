import { test } from 'node:test'
import assert from 'node:assert/strict'
import { parseEvent } from '../src/event'

test('parses a well-formed line', () => {
  assert.deepStrictEqual(parseEvent('api/users 200 12'), {
    kind: 'event',
    event: { route: 'api/users', status: 200, elapsedMs: 12 },
  })
})

test('tolerates repeated spaces between fields', () => {
  assert.deepStrictEqual(parseEvent(' api/users  200   12 '), {
    kind: 'event',
    event: { route: 'api/users', status: 200, elapsedMs: 12 },
  })
})

test('rejects a line without exactly three fields', () => {
  assert.deepStrictEqual(parseEvent('api/users 200'), { kind: 'malformed', reason: 'fields' })
  assert.deepStrictEqual(parseEvent('api/users 200 12 extra'), { kind: 'malformed', reason: 'fields' })
})

test('rejects an empty line', () => {
  assert.deepStrictEqual(parseEvent(''), { kind: 'malformed', reason: 'fields' })
})

test('rejects a non-integer status', () => {
  assert.deepStrictEqual(parseEvent('api/users 2.5 12'), { kind: 'malformed', reason: 'status' })
  assert.deepStrictEqual(parseEvent('api/users abc 12'), { kind: 'malformed', reason: 'status' })
})

test('rejects a status outside 100..599', () => {
  assert.deepStrictEqual(parseEvent('api/users 99 12'), { kind: 'malformed', reason: 'status' })
  assert.deepStrictEqual(parseEvent('api/users 600 12'), { kind: 'malformed', reason: 'status' })
})

test('accepts boundary statuses', () => {
  assert.deepStrictEqual(parseEvent('a 100 0'), { kind: 'event', event: { route: 'a', status: 100, elapsedMs: 0 } })
  assert.deepStrictEqual(parseEvent('a 599 1.5'), { kind: 'event', event: { route: 'a', status: 599, elapsedMs: 1.5 } })
})

test('rejects a negative or non-numeric elapsed field', () => {
  assert.deepStrictEqual(parseEvent('api/users 200 -1'), { kind: 'malformed', reason: 'elapsed' })
  assert.deepStrictEqual(parseEvent('api/users 200 fast'), { kind: 'malformed', reason: 'elapsed' })
})
