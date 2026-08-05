# Migrate the result union to the retryable outcome API

This repository is a small configuration-ingest library built around a
boolean-discriminated result union: `Result<T>` in `src/result.ts`, with the
helpers `ok`, `err`, `isOk`, `isErr`, and `unwrapOr`. Operations teams need
failure values to carry an explicit retry signal, so the whole codebase must
move to a new string-discriminated outcome union.

## Target API

Replace the contents of `src/result.ts` so it exports exactly this surface:

```ts
export type Outcome<T> =
  | { readonly kind: 'success'; readonly value: T }
  | { readonly kind: 'failure'; readonly error: string; readonly retryable: boolean }

export const success = <T>(value: T): Outcome<T> => /* { kind: 'success', value } */
export const failure = <T = never>(message: string, retryable: boolean): Outcome<T> =>
  /* { kind: 'failure', error: message, retryable } */
export const isSuccess = /* type guard for the success variant */
export const isFailure = /* type guard for the failure variant */
export const unwrapOr = <T>(outcome: Outcome<T>, fallback: T): T => /* current semantics */
```

`success(v)` must build exactly `{ kind: 'success', value: v }` and
`failure(m, r)` exactly `{ kind: 'failure', error: m, retryable: r }` — no
extra properties on either variant.

## Retry semantics

- A failure created at the site where the problem is detected is retryable
  exactly when its message code (the text before the first `:`) is one of the
  transient codes listed in `src/errors.ts` (`STORE_UNAVAILABLE`, `QUEUE_FULL`,
  `CLOCK_SKEW`). Every other freshly created failure has `retryable: false`.
- When a function forwards or wraps a failure produced by another call, it must
  preserve the inner failure's `retryable` value unchanged — including when it
  prefixes the message (for example the `STORE_WRITE: ...` wrap in
  `src/pipeline/run.ts`).

## Consumer updates

Migrate every module and test that uses the old union. Two consumers also
change observable shape:

- `renderSummary` (`src/report/render.ts`) keeps rendering successes as
  `OK: wrote <written> fields, audited <audited>` and renders failures as
  `FAILED(retryable=<true|false>): <error message>`.
- `summarize` (`src/report/stats.ts`): `BatchStats` becomes
  `{ successCount, failureCount, retryableCount, meanErrorLength }`, where
  `retryableCount` counts failures with `retryable === true` and
  `meanErrorLength` keeps its current semantics.

## Constraints

- After the migration the identifiers `Result`, `isOk`, and `isErr` must not
  appear anywhere under `src/` or `tests/`, not even in comments, and
  `src/result.ts` must no longer export helpers named `ok` or `err`.
- Do not add, delete, or rename files. Modify only the files this migration
  requires; every file that does not reference the old union API must remain
  byte-identical — in particular `package.json`, `package-lock.json`,
  `tsconfig.json`, and `README.md`.
- Update the existing tests to the new API. The suite must keep at least its
  current 34 test cases, with none skipped.
- When you are done, the project's `typecheck` and `test` scripts (see
  `package.json`) must both succeed.
