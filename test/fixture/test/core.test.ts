// Imports core.ts by file (exact `tests` edge) and coreFn by name (inferred symbol `tests` edge).
import { coreFn } from '../src/core'

if (coreFn() !== 1) throw new Error('fixture sanity')
