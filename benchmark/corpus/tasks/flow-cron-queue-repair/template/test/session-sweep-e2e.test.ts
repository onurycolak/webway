import { test } from 'node:test'
import assert from 'node:assert/strict'
import { FakeClock } from '../harness/fake-clock.js'
import { FakeQueue } from '../harness/fake-queue.js'
import { EffectSink } from '../src/sink.js'
import { buildApp } from '../src/app.js'

const T0 = Date.UTC(2024, 2, 10, 0, 0, 0)

test('session sweep flows from cron config to the effect sink', async () => {
  const clock = new FakeClock(T0)
  const queue = new FakeQueue()
  const sink = new EffectSink()
  const expiry = new Map<string, number>([
    ['session-a', T0 + 5 * 60_000],
    ['session-b', T0 + 10 * 60_000],
    ['session-c', T0 + 60 * 60_000],
  ])
  const app = buildApp({
    clock,
    queue,
    sink,
    reports: { fetchDailyTotal: async () => 0 },
    sessions: {
      expiredAt: (nowMs) => [...expiry.entries()].filter(([, at]) => at <= nowMs).map(([id]) => id),
      drop: (ids) => {
        for (const id of ids) expiry.delete(id)
      },
    },
  })
  app.start()
  await clock.advanceTo(T0 + 15 * 60_000)
  const sweeps = sink.ofKind('session_sweep')
  assert.equal(sweeps.length, 1)
  assert.equal(sweeps[0].swept, 2)
  assert.equal(expiry.size, 1)
  assert.deepEqual(app.dispatcher.deadLetters(), [])
})
