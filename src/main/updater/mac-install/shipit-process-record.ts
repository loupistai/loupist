import { lstat, readFile } from 'node:fs/promises'
import { runProcess } from '@orca/process-host'

export type InspectedProcess = {
  uid: number
  startedAt: string
  command: string
}

export type LockOwnerRecord = {
  pid: number
  uid?: number
  nonce?: string
  startedAt?: string
  execPath?: string
}

const MAX_RECORD_BYTES = 4_096

const isPid = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value > 0

export async function inspectMacProcess(pid: number): Promise<InspectedProcess | null> {
  if (process.platform !== 'darwin' || !isPid(pid)) {
    return null
  }
  try {
    const result = await runProcess({
      program: '/bin/ps',
      args: ['-ww', '-p', String(pid), '-o', 'uid=,lstart=,command='],
      env: { ...process.env, LC_ALL: 'C' },
      timeoutMs: 5_000,
      maxOutputBytes: 64 * 1024,
      killOnOutputLimit: true
    })
    if (result.timedOut || result.outputTruncated || (result.code !== 0 && result.code !== 1)) {
      return null
    }
    const line = result.stdout.trim()
    const match = /^(\d+)\s+(\S{3}\s+\S{3}\s+\d{1,2}\s+\d{2}:\d{2}:\d{2}\s+\d{4})\s+(.+)$/.exec(
      line
    )
    if (!match) {
      return null
    }
    return {
      uid: Number(match[1]),
      startedAt: normalizeStart(match[2]) ?? '',
      command: match[3]
    }
  } catch {
    return null
  }
}

export function normalizeStart(value: string | undefined): string | undefined {
  return value ? value.replace(/\s+/g, ' ').trim() : undefined
}

export function parseLockOwnerRecord(raw: string): LockOwnerRecord | null {
  try {
    const value: unknown = JSON.parse(raw)
    if (!value || typeof value !== 'object' || !('pid' in value) || !isPid(value.pid)) {
      return null
    }
    const record: LockOwnerRecord = { pid: value.pid }
    if ('uid' in value && typeof value.uid === 'number' && Number.isSafeInteger(value.uid)) {
      record.uid = value.uid
    }
    if ('nonce' in value && typeof value.nonce === 'string' && value.nonce.length > 0) {
      record.nonce = value.nonce
    }
    if ('startedAt' in value && typeof value.startedAt === 'string' && value.startedAt.length > 0) {
      record.startedAt = normalizeStart(value.startedAt)
    }
    if ('execPath' in value && typeof value.execPath === 'string' && value.execPath.length > 0) {
      record.execPath = value.execPath
    }
    return record
  } catch {
    return null
  }
}

export async function readBoundedRecordText(path: string): Promise<string | null> {
  try {
    const stat = await lstat(path)
    if (!stat.isFile() || stat.size > MAX_RECORD_BYTES) {
      return null
    }
    return await readFile(path, 'utf8')
  } catch {
    return null
  }
}

export type InstallLockSnapshot = {
  raw: string | null
  mtimeMs: number | null
  dev?: number
  ino?: number
  unreadable: boolean
  missing: boolean
}

export async function readInstallLockSnapshot(path: string): Promise<InstallLockSnapshot> {
  let mtimeMs: number | null = null
  let dev: number | undefined
  let ino: number | undefined
  try {
    const stat = await lstat(path)
    mtimeMs = stat.mtimeMs
    dev = stat.dev
    ino = stat.ino
    if (!stat.isFile() || stat.size > MAX_RECORD_BYTES) {
      return { raw: null, mtimeMs, dev, ino, unreadable: true, missing: false }
    }
    return {
      raw: await readFile(path, 'utf8'),
      mtimeMs,
      dev,
      ino,
      unreadable: false,
      missing: false
    }
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') {
      return { raw: '', mtimeMs: null, unreadable: false, missing: true }
    }
    return { raw: null, mtimeMs, dev, ino, unreadable: true, missing: false }
  }
}

export async function isLockOwnerStillLive(
  record: LockOwnerRecord,
  isProcessAlive: (pid: number) => boolean,
  inspectProcess?: (pid: number) => Promise<InspectedProcess | null>
): Promise<boolean> {
  if (!isProcessAlive(record.pid)) {
    return false
  }
  if (!inspectProcess) {
    return true
  }
  const proc = await inspectProcess(record.pid).catch(() => null)
  if (!proc) {
    return true
  }
  if (record.uid !== undefined && proc.uid !== record.uid) {
    return false
  }
  const expectedStart = normalizeStart(record.startedAt)
  if (expectedStart && normalizeStart(proc.startedAt) !== expectedStart) {
    return false
  }
  if (
    record.execPath &&
    proc.command !== record.execPath &&
    !proc.command.startsWith(`${record.execPath} `)
  ) {
    return false
  }
  return true
}
