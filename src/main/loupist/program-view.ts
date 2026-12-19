import type { Program, ProgramRun } from '../../shared/rpc-contract/program-params'
import { mayBeRunning } from './program-recovery'
import { requireThat } from './contract'

export function readPrograms(body: Buffer | null): StoredProgram[] {
  if (!body) {
    return []
  }
  const saved = JSON.parse(body.toString())
  requireThat(saved?.schemaVersion === 2 && Array.isArray(saved?.items), 'invalid')
  return saved.items
}

export type StoredProgram = Program & {
  approvedDigest?: string
  pausedDigest?: string
  controllerDigest?: string
  processId?: number
}
export function programView(
  { approvedDigest, pausedDigest, controllerDigest: _controller, processId, ...p }: StoredProgram,
  entry?: {
    child?: { snapshot(finished: boolean, includeLog: boolean): ProgramRun }
    next?: number
    recovery?: Program['recovery']
    connectionState?: Program['connectionState']
  },
  log = false
): Program {
  const last = entry?.child?.snapshot(false, log) ?? p.last
  return {
    ...p,
    autoStart: !!(approvedDigest || pausedDigest),
    paused: !!pausedDigest,
    pendingLaunch: !entry && processId === 0,
    recovery: !entry && mayBeRunning(processId) ? 'unconfirmed' : (entry?.recovery ?? p.recovery),
    connectionState: entry?.connectionState ?? p.connectionState,
    next: entry?.next,
    status:
      p.status === 'modified'
        ? 'modified'
        : entry?.child
          ? 'running'
          : entry?.next && p.status !== 'error'
            ? 'waiting'
            : p.status,
    last: last && !log ? { ...last, log: '' } : last
  }
}
