import type { Job } from '../queue.js'
import type { EffectSink } from '../sink.js'

export interface ReportDataSource {
  /** Returns the aggregate total for one UTC day, addressed as YYYY-MM-DD. */
  fetchDailyTotal(day: string): Promise<number>
}

const DAY_MS = 86_400_000

export const utcDayOf = (ms: number): string => new Date(ms).toISOString().slice(0, 10)

/** Rolls up the UTC day before the job's fire time into one report_rollup effect. */
export const makeRollupWorker =
  (reports: ReportDataSource, sink: EffectSink) =>
  async (job: Job): Promise<void> => {
    const day = utcDayOf(job.firedAt - DAY_MS)
    const total = await reports.fetchDailyTotal(day)
    sink.record({ kind: 'report_rollup', name: job.name, day, total, attempt: job.attempt })
  }
