import { test } from 'node:test'
import assert from 'node:assert/strict'
import { FakeClock } from '../harness/fake-clock.js'
import { FakeQueue } from '../harness/fake-queue.js'
import { Dispatcher } from '../src/dispatcher.js'
import { WorkerRegistry } from '../src/registry.js'
import type { Job } from '../src/queue.js'

const T0 = Date.UTC(2024, 2, 10, 0, 0, 0)

const makeJob = (key: string): Job => ({ name: key, queue: key, firedAt: T0, attempt: 0 })

const makeParts = () => {
  const clock = new FakeClock(T0)
  const queue = new FakeQueue()
  const registry = new WorkerRegistry()
  const dispatcher = new Dispatcher(registry, queue, clock)
  dispatcher.attach()
  return { clock, queue, registry, dispatcher }
}

test('delivers a job to its registered worker', async () => {
  const { queue, registry, dispatcher } = makeParts()
  let calls = 0
  registry.register('metrics-flush', async () => {
    calls += 1
  })
  await queue.push(makeJob('metrics-flush'))
  assert.equal(calls, 1)
  assert.deepEqual(dispatcher.deadLetters(), [])
})

test('dead-letters a job nobody registered for', async () => {
  const { queue, dispatcher } = makeParts()
  await queue.push(makeJob('ghost-key'))
  assert.equal(dispatcher.deadLetters().length, 1)
  assert.equal(dispatcher.deadLetters()[0].reason, 'no_handler')
})

test('retries a transiently failing worker with exponential backoff', async () => {
  const { clock, queue, registry, dispatcher } = makeParts()
  const attemptsSeen: number[] = []
  registry.register('flaky-key', async (job) => {
    attemptsSeen.push(job.attempt)
    if (job.attempt < 2) throw new Error('transient failure')
  })
  await queue.push(makeJob('flaky-key'))
  assert.deepEqual(attemptsSeen, [0])
  await clock.advanceBy(59_000)
  assert.deepEqual(attemptsSeen, [0])
  await clock.advanceBy(1_000)
  assert.deepEqual(attemptsSeen, [0, 1])
  await clock.advanceBy(119_000)
  assert.deepEqual(attemptsSeen, [0, 1])
  await clock.advanceBy(1_000)
  assert.deepEqual(attemptsSeen, [0, 1, 2])
  assert.deepEqual(dispatcher.deadLetters(), [])
})

test('exhausts retries into the dead-letter list', async () => {
  const { clock, queue, registry, dispatcher } = makeParts()
  let calls = 0
  registry.register('doomed-key', async () => {
    calls += 1
    throw new Error('permanent failure')
  })
  await queue.push(makeJob('doomed-key'))
  await clock.advanceBy(600_000)
  assert.equal(calls, 3)
  assert.equal(dispatcher.deadLetters().length, 1)
  assert.equal(dispatcher.deadLetters()[0].reason, 'retries_exhausted')
})
