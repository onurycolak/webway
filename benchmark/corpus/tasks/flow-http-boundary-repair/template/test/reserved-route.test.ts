import { test } from 'node:test'
import assert from 'node:assert/strict'
import { FakeHttp } from '../harness/fake-http.js'
import { FakeLedgerStore } from '../harness/fake-store.js'
import { FakeWebhookSink } from '../harness/fake-webhook.js'
import { buildApp } from '../src/app.js'
import { routes } from '../src/routes.js'
import type { Principal } from '../src/http.js'

const makeGateway = () => {
  const store = new FakeLedgerStore()
  const webhooks = new FakeWebhookSink()
  store.open('acct-1', 100)
  const principals = new Map<string, Principal>([
    ['tok_writer', { id: 'svc-billing', scopes: ['ledger.write', 'ledger.read'] }],
    ['tok_admin', { id: 'svc-compliance', scopes: ['ledger.admin'] }],
  ])
  const app = buildApp({ store, webhooks, tokens: { lookup: (token) => principals.get(token) } })
  return { store, webhooks, http: new FakeHttp(app.handle) }
}

test('the route table is exactly the signed-off contract', () => {
  assert.deepEqual(
    routes.map((route) => [route.method, route.path, route.scope, route.handler]),
    [
      ['POST', '/accounts/:account/entries', 'ledger.write', 'append-entry'],
      ['GET', '/accounts/:account/balance', 'ledger.read', 'get-balance'],
      ['POST', '/accounts/:account/reopen', 'ledger.admin', 'reopen-account'],
    ],
  )
})

test('the reserved reopen route answers 501 pending signoff', async () => {
  const { store, webhooks, http } = makeGateway()
  const response = await http.request({ method: 'POST', path: '/accounts/acct-1/reopen', token: 'tok_admin' })
  assert.equal(response.status, 501)
  assert.deepEqual(response.body, { error: 'not_implemented' })
  assert.deepEqual(store.commits(), [])
  assert.deepEqual(webhooks.deliveries(), [])
})

test('reopening is refused without the admin scope', async () => {
  const { store, webhooks, http } = makeGateway()
  const response = await http.request({ method: 'POST', path: '/accounts/acct-1/reopen', token: 'tok_writer' })
  assert.equal(response.status, 403)
  assert.deepEqual(store.commits(), [])
  assert.deepEqual(webhooks.deliveries(), [])
})
