// pubFn has no in-edges at all; it stays out of `dead` only because entrypoint.ts star-re-exports this file.
export function pubFn(): number {
  return 5
}
