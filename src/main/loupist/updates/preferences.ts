import { randomUUID } from 'node:crypto'
import { lstat, readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { renameFileWithWindowsRetryAsync } from '../../../shared/file-write/windows-retry-file-operations'
import { stableVersion } from './policy'

export type DeferredUpdate = { version: string; reason: 'active-work' }
export type Snooze = { version: string; until: number }

export async function updatePreferences(profile: string) {
  const file = join(profile, 'loupist-update-checks.json')
  let automatic = false
  let retryAt = 0
  let snooze: Snooze | undefined
  let deferred: DeferredUpdate | undefined
  try {
    const stat = await lstat(file)
    if (stat.isFile() && stat.size <= 1024) {
      const settings = JSON.parse(await readFile(file, 'utf8'))
      automatic = settings.automatic === true
      if (Number.isSafeInteger(settings.retryAt)) {
        retryAt = settings.retryAt
      }
      const pending = settings.deferred
      if (
        pending?.reason === 'active-work' &&
        typeof pending.version === 'string' &&
        stableVersion.test(pending.version)
      ) {
        deferred = { version: pending.version, reason: 'active-work' }
      }
      const reminder = settings.snooze
      if (
        typeof reminder?.version === 'string' &&
        stableVersion.test(reminder.version) &&
        Number.isSafeInteger(reminder.until) &&
        reminder.until > Date.now()
      ) {
        snooze = { version: reminder.version, until: reminder.until }
      }
    }
  } catch (error) {
    // Only an absent preference defaults to on. Corrupt or unreadable data cannot grant consent.
    automatic = error instanceof Error && 'code' in error && error.code === 'ENOENT'
  }
  let persisted = { automatic, retryAt, snooze, deferred }
  let writing = Promise.resolve()
  return {
    ...persisted,
    save: (patch: Partial<typeof persisted>) => {
      const save = writing.then(async () => {
        const next = { ...persisted, ...patch }
        const temporary = `${file}.${randomUUID()}.tmp`
        try {
          await writeFile(temporary, JSON.stringify(next), { flag: 'wx', mode: 0o600 })
          await renameFileWithWindowsRetryAsync(temporary, file)
          persisted = next
        } finally {
          await rm(temporary, { force: true }).catch(() => {})
        }
      })
      writing = save.catch(() => {})
      return save
    }
  }
}
