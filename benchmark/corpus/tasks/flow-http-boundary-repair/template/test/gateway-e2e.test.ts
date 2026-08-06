import { test } from 'node:test'
import assert from 'node:assert/strict'
import { FakeHttp } from '../harness/fake-http.js'
import { FakeLedgerStore } from '../harness/fake-store.js'
import { FakeWebhookSink } from '../harness/fake-webhook.js'
import { buildApp } from '../src/app.js'
import type { Principal } from '../src/http.js'

const makeGateway = () => {
  const store = new FakeLedgerStore()
  const webhooks = new FakeWebhookSink()
  store.open('acct-1', 100)
  const principals = new Map<string, Principal>([
    ['tok_writer', { id: 'svc-billing', scopes: ['ledger.write', 'ledger.read'] }],
    ['tok_reader', { id: 'svc-report', scopes: ['ledger.read'] }],
    ['tok_admin', { id: 'svc-compliance', scopes: ['ledger.admin'] }],
  ])
  const app = buildApp({ store, webhooks, tokens: { lookup: (token) => principals.get(token) } })
  return { store, webhooks, http: new FakeHttp(app.handle) }
}

test('a scoped write flows through to the store and the webhook sink', async () => {
  const { store, webhooks, http } = makeGateway()
  const response = await http.request({ method: 'POST', path: '/accounts/acct-1/entries', token: 'tok_writer', body: { amount: 25, memo: 'invoice 88' } })
  assert.equal(response.status, 201)
  assert.deepEqual(response.body, { seq: 1, balance: 125 })
  assert.deepEqual(store.commits(), [{ account: 'acct-1', entry: { seq: 1, amount: 25, memo: 'invoice 88', recordedBy: 'svc-billing' } }])
  assert.deepEqual(webhooks.deliveries(), [{ kind: 'entry.recorded', account: 'acct-1', seq: 1, amount: 25, balance: 125 }])
})

test('balance reads answer the committed balance', async () => {
  const { http } = makeGateway()
  const response = await http.request({ method: 'GET', path: '/accounts/acct-1/balance', token: 'tok_reader' })
  assert.equal(response.status, 200)
  assert.deepEqual(response.body, { account: 'acct-1', balance: 100 })
})

test('a token without the route scope is refused', async () => {
  const { http } = makeGateway()
  const response = await http.request({ method: 'GET', path: '/accounts/acct-1/balance', token: 'tok_admin' })
  assert.equal(response.status, 403)
  assert.deepEqual(response.body, { error: 'forbidden' })
})

test('an unknown token is refused before any work happens', async () => {
  const { store, webhooks, http } = makeGateway()
  const response = await http.request({ method: 'POST', path: '/accounts/acct-1/entries', token: 'tok_ghost', body: { amount: 25 } })
  assert.equal(response.status, 401)
  assert.deepEqual(store.commits(), [])
  assert.deepEqual(webhooks.deliveries(), [])
})
