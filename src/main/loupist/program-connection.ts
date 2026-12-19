import type { Definition, Program } from '../../shared/rpc-contract/program-params'
import type { ProgramData } from './program-data'

export type ConnectionState = NonNullable<Program['connectionState']>
export type ProgramSession = {
  data?: ProgramData
  id: string
  action: 'connect' | 'start' | 'attach' | 'stop'
  report: (state: ConnectionState) => void
}

export function managedServer(p: Definition) {
  return p.connection?.location === 'server' && p.connection.management === 'managed'
}

// Status reports are observations from an adapter, never commands or permission grants.
export function connectionReporter(session: ProgramSession) {
  let line = ''
  let skip = false
  return (chunk: Buffer) => {
    let from = 0
    while (from < chunk.length) {
      const end = chunk.indexOf(10, from)
      const until = end === -1 ? chunk.length : end
      skip ||= line.length + until - from > 1024
      if (!skip) {
        line += chunk.toString('latin1', from, until)
      }
      if (end === -1) {
        break
      }
      from = end + 1
      const record = line
      line = ''
      skip = false
      if (!record.startsWith('LOUPIST_STATUS ')) {
        continue
      }
      try {
        const event = JSON.parse(record.slice('LOUPIST_STATUS '.length))
        if (
          event.id !== session.id ||
          !['connected', 'disconnected', 'stopped', 'unknown'].includes(event.status)
        ) {
          continue
        }
        const received = Date.now()
        const date = (v: number) =>
          Number.isSafeInteger(v) && v > 0 && v <= received ? v : undefined
        session.report({
          status: event.status,
          received,
          observed: date(event.observed),
          applied: date(event.applied)
        })
      } catch {
        // Ignore malformed output without interrupting the program.
      }
    }
  }
}
