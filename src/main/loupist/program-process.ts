export { programTarget } from './program-target'
import { spawnProcess } from '@orca/process-host'
import { createPosixGroupTermination } from '@orca/process-host/posix-group-termination'
import { windowsJobObjectApi } from '../windows/windows-job-object'
import { spawnSuspendedChildInJob } from '../windows/windows-job-suspended-child'
import { environment } from './program-environment'
import type { Definition, ProgramRun } from '../../shared/rpc-contract/program-params'
import { connectionReporter, type ProgramSession } from './program-connection'
import { redactSecretLike } from '../../shared/crash-reporting/crash-report-redaction'
import { requireThat } from './contract'
import { readData } from './program-output'

function spawnProgram(p: Definition, cwd: string, workspace?: string, session?: ProgramSession) {
  const spec = { program: p.command, args: p.args, cwd, env: environment() }
  if (workspace) {
    spec.env.LOUPIST_WORKSPACE_ID = workspace
  }
  if (session) {
    spec.env.LOUPIST_PROGRAM_ACTION = session.action
    spec.env.LOUPIST_PROGRAM_ID = session.id
  }
  if (process.platform !== 'win32') {
    const child = spawnProcess({
      ...spec,
      detached: true,
      stdio: [session?.data ? 'pipe' : 'ignore', 'pipe', 'pipe']
    })
    return { child, ...createPosixGroupTermination(child, () => {}) }
  }
  // Assign before resume, so even a short-lived root cannot leave an unowned tree.
  const api = windowsJobObjectApi()
  const job = api?.createKillOnCloseJob(false)
  requireThat(api && job, 'job_unavailable')
  try {
    const started = spawnSuspendedChildInJob(api, job, spec)
    requireThat(started?.assigned, 'launch_failed')
    const { child } = started
    child.stdin?.on('error', () => {})
    if (!session?.data) {
      child.once('spawn', () => child.stdin?.end())
    }
    return { child, stop: async () => api.terminateJob(job), close: () => {} }
  } catch (error) {
    api.terminateJob(job)
    throw error
  }
}

const LOG_BYTES = 128 * 1024
export function launch(
  p: Definition,
  cwd: string,
  workspace?: string,
  session?: ProgramSession,
  onEvent?: (packet: unknown) => void,
  suppressLogs = false
) {
  const tree = spawnProgram(p, cwd, workspace, session)
  const { child } = tree
  if (child.stdout && onEvent) {
    readData(child.stdout, onEvent, 'LOUPIST_EVENT ', 8192)
  }
  if (session) {
    child.stdout?.on('data', connectionReporter(session))
    if (session.data && child.stdout && child.stdin) {
      session.data.attach(child.stdout, child.stdin)
    }
  }
  const ring = Buffer.alloc(LOG_BYTES)
  let cursor = 0
  let cachedLog: string | undefined
  let length = 0
  const append = (chunk: Buffer) => {
    if (suppressLogs) {
      return
    }
    cachedLog = undefined
    const bytes = chunk.subarray(-LOG_BYTES)
    const first = bytes.copy(ring, cursor)
    bytes.copy(ring, 0, first)
    cursor = (cursor + bytes.length) % LOG_BYTES
    length = Math.min(LOG_BYTES, length + bytes.length)
  }
  const started = Date.now()
  let cleanup: Promise<boolean> | undefined
  const stop = (graceMs?: number) => (cleanup ??= tree.stop(graceMs).catch(() => false))
  // Leave time for process-group verification and PID persistence before desktop retirement.
  const retire = () => stop(1200)
  const done = new Promise<void>((resolve) => {
    child.on('error', (error: NodeJS.ErrnoException) => append(Buffer.from(error.code ?? 'EIO')))
    child.once('exit', () => void stop())
    child.once('close', () => {
      tree.close()
      resolve()
    })
    for (const stream of [child.stdout, child.stderr]) {
      if (stream !== child.stdout || !p.connection?.writes) {
        stream?.on('data', append)
      }
      stream?.on('error', () => void stop())
    }
  }).then(async () => {
    await session?.data?.close()
    if (cleanup) {
      requireThat(await cleanup, 'termination_failed')
    }
  })
  const readLog = () => {
    const tail =
      length < LOG_BYTES
        ? ring.subarray(0, length)
        : Buffer.concat([ring.subarray(cursor), ring.subarray(0, cursor)])
    let start = 0
    while ((tail[start] & 192) === 128) {
      start++
    }
    let log = redactSecretLike(tail.subarray(start).toString('utf8'))
    if (Buffer.byteLength(log) > LOG_BYTES) {
      log = log.slice(-Math.floor(LOG_BYTES / 3))
    }
    return log
  }
  const snapshot = (finished = false, includeLog = true): ProgramRun => {
    if (!includeLog) {
      return { started, log: '' }
    }
    return {
      started,
      log: (cachedLog ??= readLog()),
      ...(finished ? { ended: Date.now(), exitCode: child.exitCode, signal: child.signalCode } : {})
    }
  }
  return { snapshot, done, stop, retire, pid: child.pid }
}
