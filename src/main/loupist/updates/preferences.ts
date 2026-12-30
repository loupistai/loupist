import { lazyZodSchema } from '../../../shared/schema/lazy-zod-schema'
import { z } from 'zod'
import { randomUUID } from 'node:crypto'
import { lstat, readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { renameFileWithWindowsRetryAsync } from '../../../shared/file-write/windows-retry-file-operations'
import type { LoupistUpdateMode } from '../../../shared/loupist/updates'
import { stableVersion } from './policy'

const preferences = lazyZodSchema(() =>
  z.object({
    automatic: z.boolean().optional(),
    mode: z.enum(['manual', 'notify', 'auto-download']).optional(),
    retryAt: z.int().nonnegative().optional(),
    snooze: z.object({ version: z.string().regex(stableVersion), until: z.int() }).optional(),
    storeSnooze: z.object({ until: z.int() }).optional()
  })
)
export type Snooze = { version: string; until: number }
export type StoreSnooze = { until: number }

export async function updatePreferences(profile: string) {
  const file = join(profile, 'loupist-update-checks.json')
  let mode: LoupistUpdateMode = 'manual'
  let retryAt = 0
  let snooze: Snooze | undefined
  let storeSnooze: StoreSnooze | undefined
  try {
    const stat = await lstat(file)
    if (stat.isFile() && stat.size <= 1024) {
      const settings = preferences.parse(JSON.parse(await readFile(file, 'utf8')))
      // Migrate legacy boolean cleanly: true -> notify, false/absent -> manual.
      mode = settings.mode ?? (settings.automatic === true ? 'notify' : 'manual')
      retryAt = settings.retryAt ?? 0
      if (settings.snooze && settings.snooze.until > Date.now()) {
        snooze = settings.snooze
      }
      if (settings.storeSnooze && settings.storeSnooze.until > Date.now()) {
        storeSnooze = settings.storeSnooze
      }
    }
  } catch (error) {
    // Only an absent preference defaults to notify. Corrupt or unreadable data fails closed to manual.
    mode =
      error instanceof Error && 'code' in error && error.code === 'ENOENT' ? 'notify' : 'manual'
  }
  let persisted = {
    mode,
    automatic: mode !== 'manual',
    retryAt,
    snooze,
    storeSnooze
  }
  let writing = Promise.resolve()
  return {
    ...persisted,
    save: (patch: Partial<typeof persisted>) => {
      const save = writing.then(async () => {
        const nextMode =
          patch.mode ??
          (patch.automatic === undefined ? persisted.mode : patch.automatic ? 'notify' : 'manual')
        const next = {
          ...persisted,
          ...patch,
          mode: nextMode,
          automatic: nextMode !== 'manual'
        }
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
