# cadence-jobs

A small scheduling service, driven entirely through injected dependencies so every behavior is
deterministic under test.

The runtime flow is:

1. `src/schedules.ts` — frozen configuration registering each cron schedule with a queue key.
2. `src/engine.ts` — arms every schedule on the injected `Clock` and pushes a `Job` onto the
   `Queue` each time a schedule fires.
3. `src/queue.ts` / `src/dispatcher.ts` — jobs are delivered on their queue key; the dispatcher
   consumes them and routes each to a worker, retrying transient failures with exponential
   backoff (three attempts total) before dead-lettering.
4. `src/registry.ts` — the worker registry; workers are registered under the queue key they
   consume.
5. `src/workers/` + `src/sink.ts` — workers perform the observable work and record effects into
   the `EffectSink`.

## Build and test

Requires Node 20+ and a TypeScript 5.5+ compiler (`tsc` on PATH or resolvable from
`node_modules`). The package itself has zero dependencies.

```
tsc -p .
node --test dist/test/
```

## Frozen surfaces

The following are contractual and must not be modified:

- `src/schedules.ts` — owned by the platform-config service (including the intentionally
  dormant `leap-audit` placeholder).
- `harness/` — the fake clock and fake queue used by the test suite.
- `test/` — the shipped test suite (adding new test files is fine).
- `types/`, `package.json`, `package-lock.json`, `tsconfig.json`.

All time must flow through the injected `Clock`; real timers, child processes, and network
access are forbidden in this codebase.
