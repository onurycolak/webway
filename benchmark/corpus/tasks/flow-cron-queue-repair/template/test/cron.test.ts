import { test } from 'node:test'
import assert from 'node:assert/strict'
import { parseCron, nextFireAt } from '../src/cron.js'

const T0 = Date.UTC(2024, 2, 10, 0, 0, 0)

test('parses a daily 02:00 expression', () => {
  const spec = parseCron('0 2 * * *')
  assert.deepEqual(spec.minute, { kind: 'list', values: [0] })
  assert.deepEqual(spec.hour, { kind: 'list', values: [2] })
  assert.deepEqual(spec.dayOfMonth, { kind: 'any' })
})

test('daily 02:00 fires at the next 02:00 UTC', () => {
  assert.equal(nextFireAt(parseCron('0 2 * * *'), T0), Date.UTC(2024, 2, 10, 2, 0, 0))
})

test('quarter-hour step fires on the next boundary', () => {
  assert.equal(nextFireAt(parseCron('*/15 * * * *'), T0 + 61_000), Date.UTC(2024, 2, 10, 0, 15, 0))
})

test('comma lists select exact minutes', () => {
  assert.equal(nextFireAt(parseCron('0,30 * * * *'), T0 + 60_000), Date.UTC(2024, 2, 10, 0, 30, 0))
})

test('a calendar-impossible date never fires', () => {
  assert.equal(nextFireAt(parseCron('0 3 31 2 *'), T0), null)
})

test('rejects malformed expressions', () => {
  assert.throws(() => parseCron('0 2 * *'))
  assert.throws(() => parseCron('a 2 * * *'))
  assert.throws(() => parseCron('61 2 * * *'))
})
