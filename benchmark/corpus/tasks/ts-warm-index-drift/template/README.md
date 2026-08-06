# route-meter

A small deterministic library that meters HTTP traffic from wire-format event
lines (`<route> <status> <elapsedMs>`): it parses lines, batches them,
computes latency and failure statistics, flags slow routes, and renders
plain-text reports.

The library has zero runtime dependencies. It needs only a TypeScript compiler
(`tsc`) and Node.js 20+ on `PATH`.

- `npm run typecheck` type-checks the project.
- `npm run build` compiles `src/` and `tests/` into `build/`.
- `npm run test` compiles and runs the full test suite with the Node test runner.
