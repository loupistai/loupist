import type { CommandHandler } from '../dispatch/dispatch'
import { getPresentNonNegativeIntegerFlag } from '../arguments/flags'
import { printResult } from '../output/command-result-output'
import { RuntimeClientError } from '../runtime/connection/types'
import { previewOccurrences } from '../../shared/automations/scheduling/automation-preview'
import { getScheduleFlag } from './automation-handler-flags'
import { getTimezoneFlags } from './automation-timezone-flag'
export const previewAutomation: CommandHandler = async ({ flags, json }) => {
  const schedule = getScheduleFlag(flags)
  if (!schedule) {
    throw new RuntimeClientError('invalid_argument', 'Choose a trigger to preview.')
  }
  const zone = getTimezoneFlags(flags).timezone ?? Intl.DateTimeFormat().resolvedOptions().timeZone
  const occurrences = previewOccurrences(schedule, zone, Date.now()).map((at) =>
    new Date(at).toISOString()
  )
  const grace = getPresentNonNegativeIntegerFlag(flags, 'missed-run-grace-minutes') ?? 720
  const result = { timezone: zone, occurrences, missedRunGraceMinutes: grace }
  printResult({ id: 'local', ok: true, result, _meta: { runtimeId: 'local' } }, json, () =>
    occurrences.length
      ? [zone, ...occurrences, `Missed run grace (minutes) ${grace}`].join('\n')
      : 'Chart signal only'
  )
}
