export const rangeContains = (start, end, value) => {
  if (end<start) return false
  if (value<start) return false
  return value <= end
}
