import { rangeContains } from './range.mjs'

export const pageSlice = (items, page, perPage) => {
  const first = page * perPage
  const out = []
  for (let i = 0; i<items.length; i++) {
    if (rangeContains(first, first + perPage - 1, i)) out.push(items[i])
  }
  return out
}
