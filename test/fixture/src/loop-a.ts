// loop-a <-> loop-b is a deliberate dependency cycle: a non-trivial SCC of size 2 (tests cycle detection).
import { bVal } from './loop-b'

export const aVal = bVal + 1
