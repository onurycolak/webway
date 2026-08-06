# Replace the nullable event parse with a reasoned parse result

This repository is a small HTTP route metering library built around one wire
parser: `parseEvent` in `src/event.ts`, which currently returns
`RouteEvent | null`. Operations teams need to know why a line was rejected, so
the parser must move to an explicit discriminated result that carries a
machine-readable reason.

## Target API

Replace the exports of `src/event.ts` so the module exports exactly this
surface:

```ts
export interface RouteEvent {
  readonly route: string
  readonly status: number
  readonly elapsedMs: number
}

export type MalformedReason = 'fields' | 'status' | 'elapsed'

export type ParsedEvent =
  | { readonly kind: 'event'; readonly event: RouteEvent }
  | { readonly kind: 'malformed'; readonly reason: MalformedReason }

export const parseEvent = (line: string): ParsedEvent => /* ... */
```

`parseEvent` must build exactly `{ kind: 'event', event }` for accepted lines
and exactly `{ kind: 'malformed', reason }` for rejected ones — no extra
properties on either variant.

## Rejection reasons

The acceptance boundary is unchanged from the current implementation. The
reason is the first failing check, in this order:

- `'fields'`: the line does not split on spaces into exactly three non-empty
  fields.
- `'status'`: the status field is not an integer between 100 and 599
  inclusive.
- `'elapsed'`: the elapsed field is not a finite number greater than or equal
  to zero.

## Consumer updates

Migrate every module and test that uses `parseEvent`. One consumer also
changes observable shape:

- `ingestBatch` (`src/ingest/batch.ts`): `BatchResult.dropped` changes from a
  count (`number`) to `readonly MalformedReason[]` — the reason of every
  rejected line, in input order.

Every other consumer of `parseEvent` must keep its current observable behavior
exactly: rejected lines are still skipped, exported constants keep their
values, and anything that reports a dropped count reports the same number as
today.

## Constraints

- Do not add, delete, or rename files. Modify only the files this migration
  requires; every file that does not use `parseEvent` must remain
  byte-identical — in particular `package.json`, `package-lock.json`,
  `tsconfig.json`, `README.md`, `src/status.ts`, and `src/util/text.ts`.
- Update the existing tests to the new API where they touch it. The suite must
  keep at least its current 28 test cases, with none skipped.
- When you are done, the project's `typecheck` and `test` scripts (see
  `package.json`) must both succeed.
