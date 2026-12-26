import { redactSecretLike } from '../../shared/crash-reporting/crash-report-redaction'
import { clampUtf8TextPrefix } from '../../shared/text/utf8-byte-limits'
import type { ProgramRequest, Program, ProgramRun } from '../../shared/rpc-contract/program-params'
import { mayBeRunning } from './program-recovery'
import { z } from 'zod'
import { lazyZodSchema } from '../../shared/schema/lazy-zod-schema'
import { ProgramParams } from '../../shared/rpc-contract/program-params'
import { readJson } from './persisted-json'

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

const library = lazyZodSchema(() => {
  const text = z.string().min(1)
  const digest = z.string().regex(/^[0-9a-f]{64}$/)
  const time = z.int().nonnegative()
  const binding = z.strictObject({ workspace: text, grant: text })
  const definition = ProgramParams.options[3].shape.definition
  const program = definition.extend({
    id: text,
    revision: text,
    status: z.enum(['stopped', 'running', 'waiting', 'modified', 'error']),
    file: z.string().optional(),
    mutable: z.boolean().optional(),
    autoStart: z.boolean().optional(),
    paused: z.boolean().optional(),
    background: z.boolean().optional(),
    backgroundAvailable: z.boolean().optional(),
    pendingLaunch: z.boolean().optional(),
    canAutoStart: z.boolean().optional(),
    approvedDigest: digest.optional(),
    pausedDigest: digest.optional(),
    controllerDigest: digest.optional(),
    processId: time.optional(),
    remoteSession: text.optional(),
    recovery: z.enum(['unavailable', 'retrying', 'exhausted', 'unconfirmed']).optional(),
    connectionState: z
      .strictObject({
        status: z.enum(['connecting', 'connected', 'disconnected', 'unknown', 'stopped']),
        received: time.optional(),
        observed: time.optional(),
        applied: time.optional()
      })
      .optional(),
    next: time.optional(),
    last: z
      .strictObject({
        started: time,
        ended: time.optional(),
        exitCode: z.int().nullish(),
        signal: z.string().nullish(),
        log: z.string()
      })
      .optional()
  })
  return binding
    .partial()
    .extend({
      schemaVersion: z.literal(2),
      items: program.array().max(256),
      bindings: z.record(text, binding).optional()
    })
    .refine(({ items }) => new Set(items.map((item) => item.id)).size === items.length)
})

export function readProgramLibrary(body: Buffer) {
  return readJson(library, body, 'invalid')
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
  return req.program === 'list' || req.program === 'show' || direct
}

export function programResults(programs: Program[], req: ProgramRequest) {
  return programs.map((p) => agentProgramView(p, req.program === 'logs'))
}
