import { parseCron, nextFireAt, type CronSpec } from './cron.js'
import type { Clock } from './clock.js'
import type { Queue } from './queue.js'
import type { ScheduleEntry } from './schedules.js'

interface ArmedSchedule {
  readonly entry: ScheduleEntry
  readonly spec: CronSpec
}

/** Arms config-registered cron schedules on the injected clock and emits fired jobs onto the queue. */
export class CronEngine {
  private readonly dormantNames: string[] = []
  private started = false

  constructor(
    private readonly entries: readonly ScheduleEntry[],
    private readonly clock: Clock,
    private readonly queue: Queue,
  ) {}

  start(): void {
    if (this.started) throw new Error('engine already started')
    this.started = true
    for (const entry of this.entries) {
      const spec = parseCron(entry.cron)
      if (nextFireAt(spec, this.clock.now()) === null) {
        this.dormantNames.push(entry.name)
        continue
      }
      this.arm({ entry, spec })
    }
  }

  /** Names of configured schedules that can never fire (kept visible for operations). */
  dormant(): readonly string[] {
    return this.dormantNames
  }

  private arm(schedule: ArmedSchedule): void {
    const at = nextFireAt(schedule.spec, this.clock.now())
    if (at === null) {
      this.dormantNames.push(schedule.entry.name)
      return
    }
    this.clock.setTimer(at - this.clock.now(), async () => {
      await this.queue.push({
        name: schedule.entry.name,
        queue: schedule.entry.queue,
        firedAt: at,
        attempt: 0,
      })
      this.arm(schedule)
    })
  }
}
