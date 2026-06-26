// consumer imports core (exact `imports` edge) and useCore calls coreFn (inferred `calls` edge).
// No test touches this file, so useCore is testedHow 'none'.
import { coreFn } from './core'

export function useCore(): number {
  return coreFn() + 10
}
