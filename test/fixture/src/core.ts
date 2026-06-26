// coreFn is imported by name in a test -> testedHow 'symbol'.
// siblingFn shares this (file-tested) file but no test references it -> testedHow 'file' (incidental).
export function coreFn(): number {
  return 1
}

export function siblingFn(): number {
  return 2
}
