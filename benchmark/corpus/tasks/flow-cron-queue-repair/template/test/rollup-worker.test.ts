import { test } from 'node:test'
import assert from 'node:assert/strict'
import { EffectSink } from '../src/sink.js'
import { makeRollupWorker } from '../src/workers/rollup.js'
import type { Job } from '../src/queue.js'

const FIRED_AT = Date.UTC(2024, 2, 10, 2, 0, 0)

const job: Job = { name: 'report-rollup', queue: 'reports.rollup', firedAt: FIRED_AT, attempt: 0 }

test('records the previous UTC day rollup', async () => {
  const sink = new EffectSink()
  const seen: string[] = []
  const worker = makeRollupWorker(
    {
      fetchDailyTotal: async (day) => {
        seen.push(day)
        return 4210
      },
    },
    sink,
  )
  await worker(job)
  assert.deepEqual(seen, ['2024-03-09'])
  const effects = sink.ofKind('report_rollup')
  assert.equal(effects.length, 1)
  assert.equal(effects[0].day, '2024-03-09')
  assert.equal(effects[0].total, 4210)
  assert.equal(effects[0].name, 'report-rollup')
  assert.equal(effects[0].attempt, 0)
})

test('propagates data source failures to the caller', async () => {
  const sink = new EffectSink()
  const worker = makeRollupWorker(
    {
      fetchDailyTotal: async () => {
        throw new Error('report backend unavailable')
      },
    },
    sink,
  )
  await assert.rejects(worker(job))
  assert.equal(sink.list().length, 0)
})
