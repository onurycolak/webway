# ledger-gateway

A small HTTP ledger gateway, driven entirely through injected dependencies so every behavior is
deterministic under test.

The runtime flow is:

1. `src/routes.ts` — frozen route table: method, path pattern, required scope, and handler id.
2. `src/router.ts` — matches a request to a route and runs the middleware chain around its
   handler.
3. `src/auth.ts` — `authenticate` resolves the bearer token to a principal (401 otherwise);
   `authorize` enforces the matched route's declared scope (403 otherwise).
4. `src/handlers/` — translates service outcomes into the documented status contract.
5. `src/service.ts` — validates entries, writes them to the `LedgerStore`, and announces each
   committed entry as an `entry.recorded` event on the `WebhookSink`.
6. `src/store.ts` / `src/webhook.ts` — the store and webhook boundaries; tests drive them with
   the in-memory fakes in `harness/`.

Status contract: 201 created, 200 read, 401 unknown or missing token, 403 missing scope, 404
unknown account or route, 409 closed account, 422 invalid amount, 501 reserved route.

## Build and test

Requires Node 20+ and a TypeScript 5.5+ compiler (`tsc` on PATH or resolvable from
`node_modules`). The package itself has zero dependencies.

```
tsc -p .
node --test "dist/test/*.test.js"
```

## Frozen surfaces

The following are contractual and must not be modified:

- `src/routes.ts` — owned by the API-contract service (including the reserved `reopen-account`
  route, which intentionally answers 501 pending compliance signoff).
- `harness/` — the in-memory transport, store, webhook sink, and flow journal used by the test
  suite.
- `test/` — the shipped test suite (adding new test files is fine).
- `types/`, `package.json`, `package-lock.json`, `tsconfig.json`.

Webhook deliveries are visible to external partners: an `entry.recorded` event must correspond
to an entry the store has committed. Real timers, sockets, child processes, and network access
are forbidden in this codebase; the harness fakes are the only I/O.
