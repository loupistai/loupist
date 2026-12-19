import { hasAutomationSchedule } from '../../automation-event-triggers'
import { nextAutomationOccurrenceAfter } from './automation-schedule-occurrences'

export function previewOccurrences(
  schedule: { rrule: string; dtstart: number },
  zone: string,
  now: number
): number[] {
  if (!hasAutomationSchedule(schedule)) {
    return []
  }
  const slots: number[] = []
  let after = now
  while (slots.length < 3) {
    after = nextAutomationOccurrenceAfter(schedule.rrule, schedule.dtstart, after, zone)
    slots.push(after)
  }
  return slots
}
