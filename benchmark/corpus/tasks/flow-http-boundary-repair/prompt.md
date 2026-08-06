# Repair the ledger gateway's boundary behavior

The service in this repository is an HTTP ledger gateway driven by a frozen route table
(`src/routes.ts`): the router matches each request to a route, the auth middleware resolves the
bearer token and enforces the route's declared scope, handlers call the ledger service, and the
service writes entries to the store and announces each one as an `entry.recorded` webhook. The
README describes the flow and the status contract.

**Symptom.** Two incident reports, both confirmed:

1. A partner integration received an `entry.recorded` webhook for an entry that never appeared
   in the ledger. The account had been closed, and the API correctly answered 409 to the caller
   — yet the webhook went out.
2. A routine token audit found that a token holding only the `ledger.read` scope POSTed a
   ledger entry. The API answered 403 as documented — yet the entry was committed to the store
   and its webhook was delivered.

The shipped test suite is green, so neither defect is covered by the existing tests.

**Your job.** Trace the request flow and repair it so that:

- authorization is decided before any downstream work: a request refused with 401 or 403 must
  produce no store write and no webhook delivery;
- webhooks announce only committed state: an `entry.recorded` event must be delivered only
  after the store has accepted the entry, never for a rejected commit.

The documented status contract (201, 200, 401, 403, 404, 409, 422, 501) and response bodies
must stay exactly as they are today.

**Constraints.**

- `src/routes.ts` is owned by the API-contract service and is contractually frozen; do not edit
  it. That includes the reserved `reopen-account` route: it intentionally answers 501 pending
  compliance signoff. Do not implement, remove, or re-scope it.
- Do not modify the test harness (`harness/`), the shipped tests (`test/`), the ambient type
  shims (`types/`), `package.json`, `package-lock.json`, or `tsconfig.json`. Adding new test
  files is allowed.
- External tooling constructs the gateway through `buildApp` exactly as the shipped end-to-end
  tests do; keep that construction surface and the store/webhook interfaces the harness
  implements stable.
- Do not introduce real timers (`setTimeout`/`setInterval`), child processes, or any network or
  socket capability; the in-memory harness fakes are the only I/O.
- Keep the fix minimal and inside the service source (`src/`).

**Verification.** `tsc -p .` must stay clean and the shipped suite (`node --test "dist/test/*.test.js"`)
must stay green. A hidden evaluation drives full request cases through the in-memory transport
— authorized, wrong-scope, unknown-token, unknown-account, invalid, and closed-account requests
— and asserts the exact store contents, the exact webhook deliveries, the order of store commit
versus webhook delivery, and that the frozen files stayed untouched.
