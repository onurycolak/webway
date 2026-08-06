import { test } from 'node:test'
import assert from 'node:assert/strict'
import { slowRoutes } from '../src/alert/slow'

test('flags each slow route once, in first-seen order', () => {
  assert.deepStrictEqual(slowRoutes(['b 200 90', 'a 200 80', 'b 200 95', 'c 200 10'], 50), ['b', 'a'])
})

test('the threshold is strict', () => {
  assert.deepStrictEqual(slowRoutes(['a 200 50'], 50), [])
  assert.deepStrictEqual(slowRoutes(['a 200 51'], 50), ['a'])
})

test('skips rejected lines', () => {
  assert.deepStrictEqual(slowRoutes(['broken', 'a abc 99'], 10), [])
})
