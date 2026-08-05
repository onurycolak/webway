import { bulkDiscount } from './pricing.mjs'

export const freeShipping = (total) => {
  const threshold = 50
  return total >= threshold
}

export const orderTotal = (unitPrice, quantity) => {
  const gross = unitPrice * quantity
  return gross * (1 - bulkDiscount(quantity))
}
