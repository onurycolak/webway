import type { Clock } from './clock.js'
import type { Queue } from './queue.js'
import { CronEngine } from './engine.js'
import { Dispatcher } from './dispatcher.js'
import { WorkerRegistry } from './registry.js'
import type { EffectSink } from './sink.js'
import { schedules } from './schedules.js'
import { makeRollupWorker, type ReportDataSource } from './workers/rollup.js'
import { makeSweepWorker, type SessionStore } from './workers/sweep.js'

export interface AppDeps {
  readonly clock: Clock
  readonly queue: Queue
  readonly sink: EffectSink
  readonly reports: ReportDataSource
  readonly sessions: SessionStore
}

export interface App {
  readonly engine: CronEngine
  readonly dispatcher: Dispatcher
  readonly registry: WorkerRegistry
  start(): void
}

/** Wires the frozen schedule config, queue, worker registry, and effect sink into one runnable app. */
export const buildApp = (deps: AppDeps): App => {
  const registry = new WorkerRegistry()
  registry.register('reports.rollup', makeRollupWorker(deps.reports, deps.sink))
  registry.register('session-sweep', makeSweepWorker(deps.sessions, deps.sink))
  const engine = new CronEngine(schedules, deps.clock, deps.queue)
  const dispatcher = new Dispatcher(registry, deps.queue, deps.clock)
  return {
    engine,
    dispatcher,
    registry,
    start: () => {
      dispatcher.attach()
      engine.start()
    },
  }
}
