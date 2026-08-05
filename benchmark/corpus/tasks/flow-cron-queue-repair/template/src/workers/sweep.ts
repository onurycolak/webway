import type { Job } from '../queue.js'
import type { EffectSink } from '../sink.js'

export interface SessionStore {
  expiredAt(nowMs: number): string[]
  drop(ids: string[]): void
}

/** Evicts sessions that have expired by the job's fire time and records one session_sweep effect. */
export const makeSweepWorker =
  (sessions: SessionStore, sink: EffectSink) =>
  async (job: Job): Promise<void> => {
    const expired = sessions.expiredAt(job.firedAt)
    sessions.drop(expired)
    sink.record({ kind: 'session_sweep', name: job.name, swept: expired.length, at: job.firedAt })
  }
