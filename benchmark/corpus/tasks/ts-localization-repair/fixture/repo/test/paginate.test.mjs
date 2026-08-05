import test from 'node:test'
import assert from 'node:assert/strict'
import { rangeContains } from '../src/range.mjs'
import { pageSlice } from '../src/paginate.mjs'

test('range end is inclusive', () => {
  assert.equal(rangeContains(1, 5, 5), true)
})

test('page slice returns the full window', () => {
  assert.deepEqual(pageSlice(['a', 'b', 'c', 'd', 'e'], 1, 2), ['c', 'd'])
})

test('value outside range', () => {
  assert.equal(rangeContains(1, 5, 6), false)
})
