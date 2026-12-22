import { updateDetails } from '../../shared/loupist/update-details'
import type { MemorySnapshot } from '../../shared/diagnostics/process-stats-types'
import type { CommandHandler } from '../dispatch/dispatch'
import { formatMemorySnapshot } from './memory-snapshot-format'
import { printResult } from '../output/command-result-output'
import { TERMINAL_DAEMON_HANDLERS } from '../terminals/terminal-daemon'

export const DIAGNOSTICS_HANDLERS: Record<string, CommandHandler> = {
  'diagnostics updates': async ({ client, json }) => {
    if (client.isRemote) {
      throw new Error('Run this command on the Loupist desktop host.')
    }
    const events = await updateDetails(client.userDataPath)
    console.log(
      json ? JSON.stringify({ events }) : events.join('\n') || 'No Loupist update events recorded.'
    )
  },
  'diagnostics memory': async ({ client, json }) => {
    const result = await client.call<MemorySnapshot>('diagnostics.memory')
    printResult(result, json, formatMemorySnapshot)
  },
  ...TERMINAL_DAEMON_HANDLERS
}
