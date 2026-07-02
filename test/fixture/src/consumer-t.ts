// Type-only import: the imports edge AND the uses edge to Widget must carry typeOnly (compile-time-only impact).
import type { Widget } from './types'

export const makeW = (): Widget | null => null
