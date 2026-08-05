import { test } from 'node:test'
import assert from 'node:assert/strict'
import { ok, err, isOk, isErr, unwrapOr, Result } from '../src/result'
import { renderSummary } from '../src/report/render'
import { summarize } from '../src/report/stats'

test('result helpers build and discriminate both variants', () => {
  const good = ok('fine')
  const bad = err<string>('CONFIG_EMPTY: config text is empty')
  assert.deepStrictEqual(good, { ok: true, value: 'fine' })
  assert.deepStrictEqual(bad, { ok: false, error: 'CONFIG_EMPTY: config text is empty' })
  assert.ok(isOk(good))
  assert.ok(isErr(bad))
})

test('unwrapOr returns the value or the fallback', () => {
  assert.strictEqual(unwrapOr(ok(3), 9), 3)
  assert.strictEqual(unwrapOr(err<number>('FIELD_VALUE: replicas must be numeric'), 9), 9)
})

test('renderSummary renders a successful run', () => {
  const rendered = renderSummary(ok({ written: 3, audited: 3 }))
  assert.strictEqual(rendered, 'OK: wrote 3 fields, audited 3')
})

test('renderSummary renders a failed run', () => {
  const rendered = renderSummary(err('CONFIG_EMPTY: config text is empty'))
  assert.strictEqual(rendered, 'FAILED: CONFIG_EMPTY: config text is empty')
})

test('summarize counts both kinds of results', () => {
  const results: Array<Result<string>> = [ok('a'), ok('b'), err('CONFIG_EMPTY: x'), err('QUEUE_FULL: y')]
  const stats = summarize(results)
  assert.strictEqual(stats.okCount, 2)
  assert.strictEqual(stats.errCount, 2)
})

test('summarize reports mean error length and clamps at zero errors', () => {
  const mixed = summarize<string>([err('CONFIG_EMPTY: x'), err('QUEUE_FULL: y')])
  assert.strictEqual(mixed.meanErrorLength, 14)
  const clean = summarize<string>([ok('a')])
  assert.strictEqual(clean.meanErrorLength, 0)
})
