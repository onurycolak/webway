import test from 'node:test'
import assert from 'node:assert/strict'
import { bulkDiscount } from '../src/pricing.mjs'

test('discount at and above the threshold', () => {
  assert.equal(bulkDiscount(10), 0.1)
  assert.equal(bulkDiscount(11), 0.1)
})

test('no discount below the threshold', () => {
  assert.equal(bulkDiscount(9), 0)
})
