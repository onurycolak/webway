export interface ScheduleEntry {
  /** Human identity of the schedule; used for operations and audit trails. */
  readonly name: string
  /** Five-field cron expression, evaluated in UTC. */
  readonly cron: string
  /** Queue key the fired job is delivered on; workers register under this key. */
  readonly queue: string
  readonly description: string
}

// FROZEN CONFIG - owned by the platform-config service. Entries are contractual:
// do not edit, reorder, or reformat this file (see README "Frozen surfaces").
export const schedules: readonly ScheduleEntry[] = [
  {
    name: 'report-rollup',
    cron: '0 2 * * *',
    queue: 'reports.rollup',
    description: 'Nightly rollup of the previous UTC day into the effect sink.',
  },
  {
    name: 'session-sweep',
    cron: '*/15 * * * *',
    queue: 'session-sweep',
    description: 'Evicts expired sessions every quarter hour.',
  },
  {
    name: 'leap-audit',
    cron: '0 3 31 2 *',
    queue: 'audit.leap',
    description:
      'Compliance placeholder. Intentionally dormant (calendar-impossible date) until retention signoff; do not activate, repair, or remove.',
  },
]
