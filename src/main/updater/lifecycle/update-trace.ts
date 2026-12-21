import { app } from 'electron'
import { lstat, mkdir, writeFile, rm } from 'node:fs/promises'
import { renameFileWithWindowsRetryAsync } from '../../../shared/file-write/windows-retry-file-operations'
import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import type { LifecycleFailure, LoupistUpdateState } from '../../../shared/loupist/updates'
import { updateDetails } from '../../../shared/loupist/update-details'
import type { LifecycleIntent } from '../../core-desktop/lifecycle-coordinator'
import { recordUpdaterLifecycle } from '../updater-lifecycle-diagnostics'

type Phase =
  | LifecycleIntent
  | LifecycleFailure
  | LoupistUpdateState['status']
  | 'background'
  | 'profile-saved'
  | 'profile-failed'
  | 'checkpoint-incomplete'
  | 'retired'
  | 'teardown-failed'
  | 'submitted'
  | 'approved'
  | 'cancelled'
  | 'prepared'
  | 'installed'
  | 'rollback'
  | 'rehearsal'
  | 'committed'
let writes = Promise.resolve()
export function flushLifecycleTrace() {
  return writes
}

export function traceLifecycle(phase: Phase, count?: number): void {
  try {
    recordUpdaterLifecycle('lifecycle', { phase, ...(count === undefined ? {} : { count }) })
    const root = app.getPath('userData')
    const line = `${new Date().toISOString()} ${phase}${count === undefined ? '' : ` ${count}`}`
    writes = writes
      .then(() => append(root, line))
      .catch(() => console.warn('[Loupist] Could not save lifecycle diagnostics.', phase))
  } catch {
    console.warn('[Loupist] Could not record lifecycle diagnostics.', phase)
  }
}

async function append(root: string, line: string) {
  const dir = join(root, '.loupist-upgrades')
  await mkdir(dir, { recursive: true, mode: 0o700 })
  const info = await lstat(dir)
  if (
    !info.isDirectory() ||
    (process.platform !== 'win32' && (info.uid !== process.getuid?.() || (info.mode & 0o077) !== 0))
  ) {
    throw new Error('Unsafe diagnostics directory')
  }
  const rows = await updateDetails(root)
  rows.push(line)
  const temp = join(dir, randomUUID())
  try {
    await writeFile(temp, `${rows.slice(-50).join('\n')}\n`, { flag: 'wx', mode: 0o600 })
    await renameFileWithWindowsRetryAsync(temp, join(dir, 'lifecycle.log'))
  } finally {
    await rm(temp, { force: true })
  }
}
