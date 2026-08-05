export const bulkDiscount = (quantity) => {
  const threshold = 10
  return quantity >= threshold ? 0.1 : 0
}
