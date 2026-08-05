import { test } from 'node:test'
import assert from 'node:assert/strict'
import { JobQueue, QUEUE_CAPACITY } from '../src/jobs/queue'
import { FakeClock } from '../src/jobs/clock'
import { scheduleJob } from '../src/jobs/scheduler'

test('enqueue assigns increasing seats', () => {
  const queue = new JobQueue()
  const first = queue.enqueue('sync')
  assert.ok(first.kind === 'success')
  if (first.kind === 'success') assert.strictEqual(first.value, 1)
  const second = queue.enqueue('flush')
  assert.ok(second.kind === 'success')
  if (second.kind === 'success') assert.strictEqual(second.value, 2)
})

test('enqueue rejects past capacity', () => {
  const queue = new JobQueue()
  for (let index = 0; index < QUEUE_CAPACITY; index++) {
    assert.ok(queue.enqueue('job ' + index).kind === 'success')
  }
  const overflow = queue.enqueue('late')
  assert.ok(overflow.kind === 'failure')
  if (overflow.kind === 'failure') {
    assert.ok(overflow.error.startsWith('QUEUE_FULL: '))
    assert.strictEqual(overflow.retryable, true)
  }
})

test('scheduleJob returns a seat-qualified id', () => {
  const scheduled = scheduleJob(new JobQueue(), new FakeClock(1000), 1000, ' sync ')
  assert.ok(scheduled.kind === 'success')
  if (scheduled.kind === 'success') assert.strictEqual(scheduled.value, 'sync#1')
})

test('scheduleJob rejects empty names', () => {
  const scheduled = scheduleJob(new JobQueue(), new FakeClock(1000), 1000, '   ')
  assert.ok(scheduled.kind === 'failure')
  if (scheduled.kind === 'failure') {
    assert.ok(scheduled.error.startsWith('JOB_NAME: '))
    assert.strictEqual(scheduled.retryable, false)
  }
})

test('scheduleJob rejects excessive clock skew', () => {
  const clock = new FakeClock(0)
  clock.tick(2000)
  const scheduled = scheduleJob(new JobQueue(), clock, 100, 'sync')
  assert.ok(scheduled.kind === 'failure')
  if (scheduled.kind === 'failure') {
    assert.ok(scheduled.error.startsWith('CLOCK_SKEW: '))
    assert.strictEqual(scheduled.retryable, true)
  }
})

test('scheduleJob forwards queue overflow failures', () => {
  const queue = new JobQueue()
  for (let index = 0; index < QUEUE_CAPACITY; index++) {
    assert.ok(queue.enqueue('job ' + index).kind === 'success')
  }
  const scheduled = scheduleJob(queue, new FakeClock(1000), 1000, 'late')
  assert.ok(scheduled.kind === 'failure')
  if (scheduled.kind === 'failure') {
    assert.ok(scheduled.error.startsWith('QUEUE_FULL: '))
    assert.strictEqual(scheduled.retryable, true)
  }
})
