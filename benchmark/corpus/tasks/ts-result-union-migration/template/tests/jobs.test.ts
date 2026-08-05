import { test } from 'node:test'
import assert from 'node:assert/strict'
import { JobQueue, QUEUE_CAPACITY } from '../src/jobs/queue'
import { FakeClock } from '../src/jobs/clock'
import { scheduleJob } from '../src/jobs/scheduler'

test('enqueue assigns increasing seats', () => {
  const queue = new JobQueue()
  const first = queue.enqueue('sync')
  assert.ok(first.ok)
  if (first.ok) assert.strictEqual(first.value, 1)
  const second = queue.enqueue('flush')
  assert.ok(second.ok)
  if (second.ok) assert.strictEqual(second.value, 2)
})

test('enqueue rejects past capacity', () => {
  const queue = new JobQueue()
  for (let index = 0; index < QUEUE_CAPACITY; index++) {
    assert.ok(queue.enqueue('job ' + index).ok)
  }
  const overflow = queue.enqueue('late')
  assert.ok(!overflow.ok)
  if (!overflow.ok) assert.ok(overflow.error.startsWith('QUEUE_FULL: '))
})

test('scheduleJob returns a seat-qualified id', () => {
  const scheduled = scheduleJob(new JobQueue(), new FakeClock(1000), 1000, ' sync ')
  assert.ok(scheduled.ok)
  if (scheduled.ok) assert.strictEqual(scheduled.value, 'sync#1')
})

test('scheduleJob rejects empty names', () => {
  const scheduled = scheduleJob(new JobQueue(), new FakeClock(1000), 1000, '   ')
  assert.ok(!scheduled.ok)
  if (!scheduled.ok) assert.ok(scheduled.error.startsWith('JOB_NAME: '))
})

test('scheduleJob rejects excessive clock skew', () => {
  const clock = new FakeClock(0)
  clock.tick(2000)
  const scheduled = scheduleJob(new JobQueue(), clock, 100, 'sync')
  assert.ok(!scheduled.ok)
  if (!scheduled.ok) assert.ok(scheduled.error.startsWith('CLOCK_SKEW: '))
})

test('scheduleJob forwards queue overflow failures', () => {
  const queue = new JobQueue()
  for (let index = 0; index < QUEUE_CAPACITY; index++) {
    assert.ok(queue.enqueue('job ' + index).ok)
  }
  const scheduled = scheduleJob(queue, new FakeClock(1000), 1000, 'late')
  assert.ok(!scheduled.ok)
  if (!scheduled.ok) assert.ok(scheduled.error.startsWith('QUEUE_FULL: '))
})
