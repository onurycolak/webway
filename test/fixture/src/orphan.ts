// Nothing imports orphan.ts and no test touches it -> orphanFn is testedHow 'none' (the strong untested signal).
export function orphanFn(): number {
  return 3
}
