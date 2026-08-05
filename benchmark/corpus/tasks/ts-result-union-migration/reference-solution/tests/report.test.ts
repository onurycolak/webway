import { test } from 'node:test'
import assert from 'node:assert/strict'
import { success, failure, isSuccess, isFailure, unwrapOr, Outcome } from '../src/result'
import { renderSummary } from '../src/report/render'
import { summarize } from '../src/report/stats'

test('outcome helpers build and discriminate both variants', () => {
  const good = success('fine')
  const bad = failure<string>('CONFIG_EMPTY: config text is empty', false)
  assert.deepStrictEqual(good, { kind: 'success', value: 'fine' })
  assert.deepStrictEqual(bad, {
    kind: 'failure',
    error: 'CONFIG_EMPTY: config text is empty',
    retryable: false,
  })
  assert.ok(isSuccess(good))
  assert.ok(isFailure(bad))
})

test('unwrapOr returns the value or the fallback', () => {
  assert.strictEqual(unwrapOr(success(3), 9), 3)
  assert.strictEqual(unwrapOr(failure<number>('FIELD_VALUE: replicas must be numeric', false), 9), 9)
})

test('renderSummary renders a successful run', () => {
  const rendered = renderSummary(success({ written: 3, audited: 3 }))
  assert.strictEqual(rendered, 'OK: wrote 3 fields, audited 3')
})

test('renderSummary renders a failed run', () => {
  const rendered = renderSummary(failure('CONFIG_EMPTY: config text is empty', false))
  assert.strictEqual(rendered, 'FAILED(retryable=false): CONFIG_EMPTY: config text is empty')
})

test('summarize counts both kinds of outcomes', () => {
  const outcomes: Array<Outcome<string>> = [
    success('a'),
    success('b'),
    failure('CONFIG_EMPTY: x', false),
    failure('QUEUE_FULL: y', true),
  ]
  const stats = summarize(outcomes)
  assert.strictEqual(stats.successCount, 2)
  assert.strictEqual(stats.failureCount, 2)
  assert.strictEqual(stats.retryableCount, 1)
})

test('summarize reports mean error length and clamps at zero failures', () => {
  const mixed = summarize<string>([
    failure('CONFIG_EMPTY: x', false),
    failure('QUEUE_FULL: y', true),
  ])
  assert.strictEqual(mixed.meanErrorLength, 14)
  const clean = summarize<string>([success('a')])
  assert.strictEqual(clean.meanErrorLength, 0)
})
