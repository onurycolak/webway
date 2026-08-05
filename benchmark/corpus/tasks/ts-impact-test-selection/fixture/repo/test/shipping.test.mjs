import test from 'node:test'
import assert from 'node:assert/strict'
import { freeShipping, orderTotal } from '../src/shipping.mjs'

test('free shipping starts exactly at the threshold', () => {
  assert.equal(freeShipping(50), true)
  assert.equal(freeShipping(49), false)
})

test('small orders pay full price', () => {
  assert.equal(orderTotal(10, 2), 20)
})
