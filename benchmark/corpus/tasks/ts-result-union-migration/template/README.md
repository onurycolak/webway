# config-relay

A small deterministic library that ingests plain-text `key=value` configuration,
validates it against a field schema, normalizes entries, writes them to an
in-memory store with an audit trail, schedules follow-up jobs, and reports
batch statistics.

The library has zero runtime dependencies. It needs only a TypeScript compiler
(`tsc`) and Node.js 20+ on `PATH`.

- `npm run typecheck` type-checks the project.
- `npm run build` compiles `src/` and `tests/` into `build/`.
- `npm run test` compiles and runs the full test suite with the Node test runner.
