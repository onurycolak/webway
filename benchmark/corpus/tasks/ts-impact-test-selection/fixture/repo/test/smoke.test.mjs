import test from 'node:test'
import assert from 'node:assert/strict'
import { canReserve } from '../src/inventory.mjs'
import { bulkDiscount } from '../src/pricing.mjs'
import { freeShipping, orderTotal } from '../src/shipping.mjs'

test('smoke: far-from-boundary behavior', () => {
  assert.equal(canReserve(3, 10), false)
  assert.equal(bulkDiscount(50), 0.1)
  assert.equal(freeShipping(10), false)
  assert.equal(orderTotal(5, 1), 5)
})
