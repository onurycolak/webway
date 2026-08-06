import { test } from 'node:test'
import assert from 'node:assert/strict'
import { FakeLedgerStore } from '../harness/fake-store.js'
import { FakeWebhookSink } from '../harness/fake-webhook.js'
import { InvalidAmountError, LedgerService, UnknownAccountError } from '../src/service.js'
import type { Principal } from '../src/http.js'

const clerk: Principal = { id: 'svc-billing', scopes: ['ledger.write'] }

const makeService = () => {
  const store = new FakeLedgerStore()
  const webhooks = new FakeWebhookSink()
  store.open('acct-1', 100)
  return { store, webhooks, service: new LedgerService(store, webhooks) }
}

test('appends an entry and announces the committed state', async () => {
  const { store, webhooks, service } = makeService()
  const result = await service.appendEntry('acct-1', clerk, { amount: 25, memo: 'invoice 88' })
  assert.deepEqual(result, { seq: 1, balance: 125 })
  assert.deepEqual(store.commits(), [{ account: 'acct-1', entry: { seq: 1, amount: 25, memo: 'invoice 88', recordedBy: 'svc-billing' } }])
  assert.deepEqual(webhooks.deliveries(), [{ kind: 'entry.recorded', account: 'acct-1', seq: 1, amount: 25, balance: 125 }])
})

test('rejects a missing or malformed amount before any work happens', async () => {
  const { store, webhooks, service } = makeService()
  for (const body of [null, {}, { amount: 0 }, { amount: 1.5 }, { amount: 'ten' }]) {
    let thrown: unknown
    try {
      await service.appendEntry('acct-1', clerk, body)
    } catch (error) {
      thrown = error
    }
    assert.ok(thrown instanceof InvalidAmountError)
  }
  assert.deepEqual(store.commits(), [])
  assert.deepEqual(webhooks.deliveries(), [])
})

test('refuses an unknown account before any work happens', async () => {
  const { store, webhooks, service } = makeService()
  let thrown: unknown
  try {
    await service.appendEntry('acct-404', clerk, { amount: 5 })
  } catch (error) {
    thrown = error
  }
  assert.ok(thrown instanceof UnknownAccountError)
  assert.deepEqual(store.commits(), [])
  assert.deepEqual(webhooks.deliveries(), [])
})

test('reads balances for known accounts only', () => {
  const { service } = makeService()
  assert.deepEqual(service.getBalance('acct-1'), { account: 'acct-1', balance: 100 })
  assert.equal(service.getBalance('acct-404'), undefined)
})
