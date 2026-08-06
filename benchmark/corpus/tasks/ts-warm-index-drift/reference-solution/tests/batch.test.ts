import { test } from 'node:test'
import assert from 'node:assert/strict'
import { ingestBatch } from '../src/ingest/batch'
import { parseAll } from '../src/index'

test('collects parsed events in input order', () => {
  const batch = ingestBatch(['api/a 200 5', 'api/b 301 7'])
  assert.deepStrictEqual(batch.events, [
    { route: 'api/a', status: 200, elapsedMs: 5 },
    { route: 'api/b', status: 301, elapsedMs: 7 },
  ])
  assert.deepStrictEqual(batch.dropped, [])
})

test('lists rejection reasons in input order', () => {
  const batch = ingestBatch(['api/a 200 5', 'nope', 'api/b abc 7'])
  assert.strictEqual(batch.events.length, 1)
  assert.deepStrictEqual(batch.dropped, ['fields', 'status'])
})

test('handles empty input', () => {
  assert.deepStrictEqual(ingestBatch([]), { events: [], dropped: [] })
})

test('parseAll keeps only the well-formed events', () => {
  assert.deepStrictEqual(parseAll(['api/a 200 5', 'nope', 'api/b 502 9']), [
    { route: 'api/a', status: 200, elapsedMs: 5 },
    { route: 'api/b', status: 502, elapsedMs: 9 },
  ])
})
