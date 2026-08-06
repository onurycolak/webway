import { test } from 'node:test'
import assert from 'node:assert/strict'
import { authenticate, authorize, type TokenDirectory } from '../src/auth.js'
import type { Principal, RouteContext } from '../src/http.js'

const principal: Principal = { id: 'svc-report', scopes: ['ledger.read'] }

const tokens: TokenDirectory = {
  lookup: (token) => (token === 'tok_ok' ? principal : undefined),
}

const ctxOf = (headers: Record<string, string>): RouteContext => ({
  method: 'GET',
  path: '/accounts/acct-1/balance',
  headers,
  body: null,
  params: { account: 'acct-1' },
  scope: 'ledger.read',
})

test('a request without an authorization header is answered 401', async () => {
  let nextRan = false
  const response = await authenticate(tokens)(ctxOf({}), async () => {
    nextRan = true
    return { status: 200, body: null }
  })
  assert.equal(response.status, 401)
  assert.deepEqual(response.body, { error: 'unauthorized' })
  assert.equal(nextRan, false)
})

test('an unknown token is answered 401 without reaching the handler', async () => {
  let nextRan = false
  const response = await authenticate(tokens)(ctxOf({ authorization: 'Bearer tok_ghost' }), async () => {
    nextRan = true
    return { status: 200, body: null }
  })
  assert.equal(response.status, 401)
  assert.equal(nextRan, false)
})

test('a known token attaches its principal for downstream steps', async () => {
  let seen: RouteContext | undefined
  const response = await authenticate(tokens)(ctxOf({ authorization: 'Bearer tok_ok' }), async (ctx) => {
    seen = ctx
    return { status: 204, body: null }
  })
  assert.equal(response.status, 204)
  assert.deepEqual(seen?.principal, principal)
})

test('a principal lacking the route scope is answered 403', async () => {
  const ctx: RouteContext = { ...ctxOf({}), scope: 'ledger.write', principal }
  const response = await authorize()(ctx, async () => ({ status: 201, body: null }))
  assert.equal(response.status, 403)
  assert.deepEqual(response.body, { error: 'forbidden' })
})

test('a principal holding the route scope passes through untouched', async () => {
  const ctx: RouteContext = { ...ctxOf({}), principal }
  const response = await authorize()(ctx, async () => ({ status: 204, body: null }))
  assert.equal(response.status, 204)
})
