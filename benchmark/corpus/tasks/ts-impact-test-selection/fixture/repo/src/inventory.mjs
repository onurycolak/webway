export const canReserve = (stock, want) => {
  if (!Number.isInteger(want) || want<1) return false
  if (!Number.isInteger(stock) || stock<0) return false
  return want <= stock
}
