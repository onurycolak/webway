import test from 'node:test'
import assert from 'node:assert/strict'
import { canReserve } from '../src/inventory.mjs'
import { bulkDiscount } from '../src/pricing.mjs'

test('reserving the exact remaining stock is allowed', () => {
  assert.equal(canReserve(5, 5), true)
  assert.equal(canReserve(5, 6), false)
})

test('bulk discount starts exactly at the threshold', () => {
  assert.equal(bulkDiscount(10), 0.1)
  assert.equal(bulkDiscount(9), 0)
})
