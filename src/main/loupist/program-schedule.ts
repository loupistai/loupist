import { draining } from './write-barrier'
import { nextAutomationOccurrenceAfter } from '../../shared/automations/scheduling/automation-schedule-occurrences'
import { isValidAutomationCronSchedule } from '../../shared/automations/scheduling/automation-schedule-parsing'
import type { Definition } from '../../shared/rpc-contract/program-params'
import { requireThat } from './contract'

export function nextTime(p: Definition, now: number) {
  if (p.kind === 'daemon') {
    return undefined
  }
  const schedule = p.schedule?.trim()
  requireThat(schedule, 'missing_schedule')
  const interval = /^([1-9]\d{0,5})([smh])$/.exec(schedule)
  if (interval) {
    return now + Number(interval[1]) * { s: 1000, m: 60000, h: 3600000 }[interval[2]]!
  }
  requireThat(isValidAutomationCronSchedule(schedule), 'invalid_schedule')
  return nextAutomationOccurrenceAfter(schedule, now, now)
}

// Wake for the earliest idle schedule. Back off workspace-lifetime checks while nothing changes.
export function programClock(
  entries: () => Iterable<{ next?: number; child?: unknown }>,
  tick: () => Promise<void>
) {
  let timer: ReturnType<typeof setTimeout> | undefined
  let closed = false
  function update(delay = 1000) {
    clearTimeout(timer)
    if (closed) {
      return
    }
    let wait = Infinity
    const now = Date.now()
    for (const entry of entries()) {
      wait = Math.min(wait, delay)
      if (entry.next && !entry.child) {
        wait = Math.min(wait, entry.next - now)
      }
    }
    if (!Number.isFinite(wait)) {
      return
    }
    timer = setTimeout(
      () => {
        const next = () => update(Math.min(delay * 2, 30000))
        void tick().then(next, next)
      },
      Math.max(draining() ? 1000 : 0, wait)
    )
  }
  return {
    update,
    close() {
      closed = true
      clearTimeout(timer)
    }
  }
}
