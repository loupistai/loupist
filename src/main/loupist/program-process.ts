import { indirectFiles, hashPath, scriptInvocation } from './program-inputs'
import { createHash } from 'node:crypto'
import { constants } from 'node:fs'
import { open, realpath, stat } from 'node:fs/promises'
import { basename, isAbsolute, relative, resolve, sep } from 'node:path'
import { spawnProcess } from '@orca/process-host'
import { createPosixGroupTermination } from '@orca/process-host/posix-group-termination'
import { parseShellArgs } from '../../shared/shell-args'
import {
  hasNativeExecutableMagic,
  NATIVE_EXECUTABLE_HEAD_BYTES,
  readFileHead
} from '../../shared/shell/launch/cli-runtime-pairing-inputs'
import { windowsJobObjectApi } from '../windows/windows-job-object'
import { spawnSuspendedChildInJob } from '../windows/windows-job-suspended-child'
import { environment } from './program-environment'
import type { Definition, ProgramRun } from '../../shared/rpc-contract/program-params'
import { connectionReporter, type ProgramSession } from './program-connection'
import { redactSecretLike } from '../../shared/crash-reporting/crash-report-redaction'
import { requireThat } from './contract'
import { readData } from './program-output'

function within(root: string, path: string) {
  const part = relative(root, path)
  return !isAbsolute(part) && part !== '..' && !part.startsWith(`..${sep}`)
}

const shell = /^(?:(?:ba|da|z|k|fi)?sh|cmd|powershell|pwsh)(?:\.exe)?$/i

function shellCommandIndex(words: string[], index: number) {
  const flag = words[index]
  if (/^(?:\/[ck]|-command)$/i.test(flag)) {
    return index + 1
  }
  if (!/^-\w*c$/i.test(flag)) {
    return -1
  }
  let operand = index + 1
  while (operand < words.length && /^(?:[-+][a-zA-Z]+|--[\w-]+)$/.test(words[operand])) {
    operand += /^[-+]\w*[oO]$/.test(words[operand]) ? 2 : 1
  }
  return words[operand] === '--' ? operand + 1 : operand
}

function programArguments(p: Definition) {
  // The shell can itself be an argument, e.g. env sh -c 'node collector.js'.
  const words = [...p.args]
  const interpreter = [p.command, ...words].findIndex((word) => shell.test(basename(word)))
  if (interpreter !== -1) {
    for (let i = interpreter; i < words.length - 1; i++) {
      const operand = shellCommandIndex(words, i)
      if (operand >= 0 && operand < words.length) {
        words.push(...parseShellArgs(words[operand], { splitOperators: true }))
        requireThat(words.length <= 128, 'too_many_arguments')
      }
    }
  }
  return new Set(words)
}

async function scriptPath(cwd: string, arg: string, path: string) {
  const target = await realpath(path).catch((error: NodeJS.ErrnoException) => {
    if (['ENOENT', 'ENOTDIR', 'ENAMETOOLONG', 'EINVAL'].includes(error.code ?? '')) {
      return null
    }
    throw error
  })
  // POSIX follows symlinks before '..', while some interpreters normalize first.
  if (process.platform !== 'win32' && arg.includes('/../')) {
    const literal = isAbsolute(arg) ? arg : `${cwd}${sep}${arg}`
    const actual = await realpath(literal).catch(() => null)
    requireThat(actual === target, 'invalid_script')
  }
  return target
}

export async function programTarget(workspace: string, p: Definition, approve: boolean) {
  const root = await realpath(workspace)
  const cwd = await realpath(resolve(workspace, p.cwd))
  requireThat(within(root, cwd) && (await stat(cwd)).isDirectory(), 'invalid_directory')
  const hash = createHash('sha256').update(JSON.stringify([cwd, p.command, p.args]))
  if (p.connection) {
    hash.update(JSON.stringify(p.connection))
  }
  const files = new Set<string>()
  let file: string | undefined
  const commandPath =
    p.command.includes('/') || (process.platform === 'win32' && /[\\:]/.test(p.command))
  const invocation = scriptInvocation(p)
  const indirect = indirectFiles(cwd, root, p, invocation?.module)
  let localExecutable = false
  let script: string | undefined
  const candidates = [...programArguments(p), ...indirect]
  if (!commandPath) {
    await hashPath(hash, p, environment().PATH)
  }
  if (commandPath) {
    candidates.unshift(p.command)
  }
  let remaining = 64 * 1024 * 1024
  for (const [index, raw] of candidates.entries()) {
    const command = commandPath && index === 0
    const arg =
      !command && raw !== invocation?.script && raw.startsWith('-') && raw.includes('=')
        ? raw.slice(raw.indexOf('=') + 1)
        : raw
    if (!arg) {
      continue
    }
    const path = resolve(cwd, arg)
    const local = within(root, path)
    if (process.platform === 'win32' && !local) {
      requireThat(!path.startsWith('\\\\'), 'invalid_script')
    }
    const target = await scriptPath(cwd, arg, path)
    if (process.platform === 'win32' && target && !within(root, target)) {
      requireThat(!target.startsWith('\\\\'), 'invalid_script')
    }
    const info = target && (await stat(target, { bigint: true }))
    if (!target || !info || !info.isFile()) {
      requireThat(!command, 'invalid_script')
      continue
    }
    if (!local || !within(root, target)) {
      // A virtualenv can link to a host interpreter. Never follow a script out of the workspace.
      requireThat(command && (local || isAbsolute(arg)), 'invalid_script')
      const head = await readFileHead(target, NATIVE_EXECUTABLE_HEAD_BYTES)
      requireThat(
        hasNativeExecutableMagic(head) &&
          (process.platform === 'win32' ? /\.(?:exe|com)$/i.test(arg) : head[0] !== 0x4d),
        'invalid_script'
      )
      files.add(path)
      hash.update(JSON.stringify([target, [info.dev, info.ino, info.size, info.ctimeNs].join('-')]))
      continue
    }
    localExecutable ||= command
    files.add(path)
    if (!command && raw === invocation?.script) {
      script = target
    }
    file ??= target
    if (!approve) {
      continue
    }
    const handle = await open(
      target,
      constants.O_RDONLY | (constants.O_NONBLOCK ?? 0) | (constants.O_NOFOLLOW ?? 0)
    )
    try {
      const info = await handle.stat()
      remaining -= info.size
      requireThat(info.isFile() && remaining >= 0, 'invalid_script')
      hash.update(JSON.stringify([arg, target, info.size]))
      for await (const chunk of handle.createReadStream({ autoClose: false, end: info.size })) {
        hash.update(chunk)
      }
    } finally {
      await handle.close()
    }
  }
  const executable = basename(p.command)
  file = script ?? file
  const canAutoStart = !!(
    file &&
    !indirect.length &&
    !shell.test(executable) &&
    (invocation ? script : localExecutable)
  )
  return {
    cwd,
    file,
    files,
    mutable: !commandPath || !canAutoStart,
    canAutoStart,
    missingScript: !!invocation?.script && !script,
    digest: hash.digest('hex')
  }
}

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

const LOG_BYTES = 16384
export function launch(
  p: Definition,
  cwd: string,
  workspace?: string,
  session?: ProgramSession,
  onEvent?: (packet: unknown) => void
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
  let length = 0
  const append = (chunk: Buffer) => {
    const bytes = chunk.subarray(-LOG_BYTES)
    const first = bytes.copy(ring, cursor)
    bytes.copy(ring, 0, first)
    cursor = (cursor + bytes.length) % LOG_BYTES
    length = Math.min(LOG_BYTES, length + bytes.length)
  }
  const started = Date.now()
  let cleanup: Promise<boolean> | undefined
  const stop = () => (cleanup ??= tree.stop().catch(() => false))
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
  const snapshot = (finished = false, includeLog = true): ProgramRun => {
    if (!includeLog) {
      return { started, log: '' }
    }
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
    return {
      started,
      log,
      ...(finished ? { ended: Date.now(), exitCode: child.exitCode, signal: child.signalCode } : {})
    }
  }
  return { snapshot, done, stop, pid: child.pid }
}
