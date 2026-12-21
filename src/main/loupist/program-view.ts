import { redactSecretLike } from '../../shared/crash-reporting/crash-report-redaction'
import { clampUtf8TextPrefix } from '../../shared/text/utf8-byte-limits'
import type { ProgramRequest, Program, ProgramRun } from '../../shared/rpc-contract/program-params'
import { mayBeRunning } from './program-recovery'
import { requireThat } from './contract'

export function revoke(p: StoredProgram) {
  delete p.approvedDigest
  delete p.pausedDigest
  delete p.background
}

export function detachProgram(p: StoredProgram) {
  revoke(p)
  if (p.remoteSession) {
    delete p.remoteSession
    delete p.controllerDigest
    p.recovery = 'unconfirmed'
    p.connectionState = { status: 'unknown' }
  }
}

export function readPrograms(body: Buffer | null): StoredProgram[] {
  if (!body) {
    return []
  }
  const saved = JSON.parse(body.toString())
  requireThat(saved?.schemaVersion === 2 && Array.isArray(saved?.items), 'invalid')
  return saved.items
}

export type ProgramBinding = { workspace: string; grant: string }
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

export function agentProgramView(program: Program, logs: boolean) {
  const { id, name, status, revision, kind, mode, autoStart, paused, next, recovery, last } =
    program
  const clean = (value: string) =>
    redactSecretLike(value).replace(
      /\b(?:authorization|app[_-]?key|app[_-]?secret|approval[_-]?key|password|token|secret|api[_-]?key)["']?\s*(?:[:=]|\s)\s*[^\r\n]*/giu,
      '[redacted]'
    )
  return {
    id,
    name: clean(name),
    status,
    revision,
    kind,
    mode,
    autoStart,
    paused,
    next,
    connectionState: program.connectionState,
    recovery,
    ...(last && {
      last: {
        started: last.started,
        ended: last.ended,
        exitCode: last.exitCode,
        signal: last.signal,
        log: logs ? clampUtf8TextPrefix(clean(last.log), 16384) : ''
      }
    })
  }
}

export function linkedProgramAllowed(req: ProgramRequest, direct = false) {
  return req.program === 'list' || req.program === 'show' || (direct && req.program !== 'remove')
}

export function programResults(programs: Program[], req: ProgramRequest) {
  return programs.map((p) => agentProgramView(p, req.program === 'logs'))
}
