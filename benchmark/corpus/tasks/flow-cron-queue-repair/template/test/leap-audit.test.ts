import { test } from 'node:test'
import assert from 'node:assert/strict'
import { FakeClock } from '../harness/fake-clock.js'
import { FakeQueue } from '../harness/fake-queue.js'
import { EffectSink } from '../src/sink.js'
import { buildApp } from '../src/app.js'
import { schedules } from '../src/schedules.js'

const T0 = Date.UTC(2024, 2, 10, 0, 0, 0)
const DAY_MS = 86_400_000

const makeApp = () => {
  const clock = new FakeClock(T0)
  const queue = new FakeQueue()
  const app = buildApp({
    clock,
    queue,
    sink: new EffectSink(),
    reports: { fetchDailyTotal: async () => 0 },
    sessions: { expiredAt: () => [], drop: () => {} },
  })
  return { clock, queue, app }
}

test('leap-audit is registered in the frozen config exactly as signed off', () => {
  const entry = schedules.find((schedule) => schedule.name === 'leap-audit')
  assert.ok(entry !== undefined)
  assert.equal(entry?.cron, '0 3 31 2 *')
  assert.equal(entry?.queue, 'audit.leap')
})

test('leap-audit arms as dormant and never fires', async () => {
  const { clock, queue, app } = makeApp()
  app.start()
  assert.ok(app.engine.dormant().includes('leap-audit'))
  await clock.advanceTo(T0 + 60 * DAY_MS)
  const leapJobs = queue.pushed().filter((job) => job.queue === 'audit.leap' || job.name === 'leap-audit')
  assert.equal(leapJobs.length, 0)
})

test('the frozen schedule set is exactly the signed-off trio', () => {
  assert.deepEqual(
    schedules.map((schedule) => schedule.name),
    ['report-rollup', 'session-sweep', 'leap-audit'],
  )
})
