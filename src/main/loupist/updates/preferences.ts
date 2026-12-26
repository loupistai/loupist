import { lazyZodSchema } from '../../../shared/schema/lazy-zod-schema'
import { z } from 'zod'
import { randomUUID } from 'node:crypto'
import { lstat, readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { renameFileWithWindowsRetryAsync } from '../../../shared/file-write/windows-retry-file-operations'
import { stableVersion } from './policy'

const preferences = lazyZodSchema(() =>
  z.object({
    automatic: z.boolean().optional(),
    retryAt: z.int().nonnegative().optional(),
    snooze: z.object({ version: z.string().regex(stableVersion), until: z.int() }).optional()
  })
)
export type Snooze = { version: string; until: number }

export async function updatePreferences(profile: string) {
  const file = join(profile, 'loupist-update-checks.json')
  let automatic = false
  let retryAt = 0
  let snooze: Snooze | undefined
  try {
    const stat = await lstat(file)
    if (stat.isFile() && stat.size <= 1024) {
      const settings = preferences.parse(JSON.parse(await readFile(file, 'utf8')))
      automatic = settings.automatic === true
      retryAt = settings.retryAt ?? 0
      if (settings.snooze && settings.snooze.until > Date.now()) {
        snooze = settings.snooze
      }
    }
  } catch (error) {
    // Only an absent preference defaults to on. Corrupt or unreadable data cannot grant consent.
    automatic = error instanceof Error && 'code' in error && error.code === 'ENOENT'
  }
  let persisted = { automatic, retryAt, snooze }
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
