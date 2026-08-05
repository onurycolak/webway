export const clamp = (value: number, low: number, high: number): number =>
  value < low ? low : value > high ? high : value

export const mean = (values: readonly number[]): number => {
  if (values.length === 0) return 0
  let total = 0
  for (const value of values) total += value
  return total / values.length
}
