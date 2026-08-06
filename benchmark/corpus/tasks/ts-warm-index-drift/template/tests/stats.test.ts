import { test } from 'node:test'
import assert from 'node:assert/strict'
import { maxLatency, meanLatency } from '../src/stats/latency'
import { countFailures, errorRate } from '../src/stats/errors'

test('meanLatency averages event latencies', () => {
  assert.strictEqual(meanLatency(['a 200 10', 'b 200 20']), 15)
})

test('meanLatency skips rejected lines', () => {
  assert.strictEqual(meanLatency(['a 200 10', 'broken', 'b 200 30']), 20)
})

test('meanLatency of no events is 0', () => {
  assert.strictEqual(meanLatency([]), 0)
  assert.strictEqual(meanLatency(['broken']), 0)
})

test('maxLatency returns the slowest latency and 0 for no events', () => {
  assert.strictEqual(maxLatency(['a 200 10', 'b 200 40', 'c 200 20']), 40)
  assert.strictEqual(maxLatency([]), 0)
})

test('errorRate is server failures over events', () => {
  assert.strictEqual(errorRate(['a 200 1', 'b 500 1', 'c 404 1', 'd 503 1']), 0.5)
  assert.strictEqual(countFailures(['a 200 1', 'b 500 1', 'c 404 1', 'd 503 1']), 2)
})

test('errorRate of no events is 0', () => {
  assert.strictEqual(errorRate([]), 0)
  assert.strictEqual(errorRate(['broken input line']), 0)
})
