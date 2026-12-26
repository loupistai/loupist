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

export function programClock(
  entries: () => Iterable<{ next?: number; child?: unknown }>,
  tick: () => Promise<void>
) {
  let timer: ReturnType<typeof setTimeout> | undefined
  let closed = false
  let checking = false
  let requested = false
  function update() {
    clearTimeout(timer)
    if (closed || checking) {
      return
    }
    let next = requested ? Date.now() : Infinity
    for (const entry of entries()) {
      if (entry.next && !entry.child) {
        next = Math.min(next, entry.next)
      }
    }
    if (!Number.isFinite(next)) {
      return
    }
    const wait = Math.max(draining() ? 1000 : 0, next - Date.now())
    // Longer delays wrap to 1 ms in Node.
    timer = setTimeout(
      async () => {
        if (Date.now() < next || draining()) {
          update()
          return
        }
        checking = true
        requested = false
        try {
          await tick()
        } catch {
          console.warn('[Loupist] Could not check scheduled programs.')
        } finally {
          checking = false
          update()
        }
      },
      Math.min(wait, 2_147_483_647)
    )
  }
  return {
    update,
    wake() {
      if (!requested) {
        requested = true
        update()
      }
    },
    close() {
      closed = true
      clearTimeout(timer)
    }
  }
}
