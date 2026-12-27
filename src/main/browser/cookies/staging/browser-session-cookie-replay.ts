import {
  constants,
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  statSync,
  unlinkSync
} from 'node:fs'
import { dirname, join } from 'node:path'
import { isOwnedCookieStagePath } from './browser-cookie-staged-path'
import type { PendingBrowserCookieImport } from '../../sessions/profiles/browser-session-meta-store'
import { renameFileWithWindowsRetry } from '../../../../shared/file-write/windows-retry-file-operations'
import {
  applyScopedStagedCookieImport,
  isScopedStagedCookieImport,
  isPermanentStagedCookieImportFailure,
  InvalidStagedCookieImportError,
  removeCookieImportScopeMarker,
  SCOPED_COOKIE_IMPORT_FORMAT
} from './browser-cookie-staged-import'
import { resolveChromiumCookiesPath } from '../chromium/chromium-cookie-path'

function safeDirectory(path: string): boolean {
  return lstatSync(path, { throwIfNoEntry: false })?.isDirectory() ?? true
}

function safeDatabase(path: string): boolean {
  return ['', '-wal', '-shm', '-journal', '.consumed'].every((suffix) => {
    const file = lstatSync(path + suffix, { throwIfNoEntry: false })
    return !file || (file.isFile() && file.nlink === 1)
  })
}

function unlinkStagedCookieDb(stagedPath: string): void {
  for (const suffix of ['', '-wal', '-shm', '-journal']) {
    try {
      unlinkSync(stagedPath + suffix)
    } catch {}
  }
}

function scopedPendingPath(entry: PendingBrowserCookieImport): string | null {
  return typeof entry !== 'string' && entry.format === SCOPED_COOKIE_IMPORT_FORMAT
    ? entry.path
    : null
}

function partitionCookiesPath(userDataPath: string, partition: string): string | null {
  const partitionName = partition.replace('persist:', '')
  const partitionDir = join(userDataPath, 'Partitions', partitionName)
  if (
    !safeDirectory(dirname(partitionDir)) ||
    !safeDirectory(partitionDir) ||
    !safeDirectory(join(partitionDir, 'Network'))
  ) {
    return null
  }
  // Replay into the partition's existing modern or legacy DB location.
  const path = resolveChromiumCookiesPath(partitionDir) ?? join(partitionDir, 'Cookies')
  return safeDatabase(path) ? path : null
}

function consumeStagedCookieImport(stagedPath: string): void {
  // Consume before updating metadata so a failed metadata write cannot replay stale cookies.
  const consumedPath = `${stagedPath}.consumed`
  renameFileWithWindowsRetry(stagedPath, consumedPath)
  for (const path of [
    consumedPath,
    `${stagedPath}-wal`,
    `${stagedPath}-shm`,
    `${stagedPath}-journal`
  ]) {
    try {
      unlinkSync(path)
    } catch {}
  }
}

export type StagedCookieReplay = {
  userDataPath: string
  activeOrcaProfileId: string
  knownPartitions: Set<string>
  pendingCookieImports: Record<string, PendingBrowserCookieImport>
}

// Worker only. Finish all SQLite writes before Chromium opens any partition.
export function replayStagedCookies({
  userDataPath,
  activeOrcaProfileId,
  knownPartitions,
  pendingCookieImports
}: StagedCookieReplay): string[] {
  const completed: string[] = []
  for (const [partition, pendingEntry] of Object.entries(pendingCookieImports)) {
    const path = typeof pendingEntry === 'string' ? pendingEntry : pendingEntry.path
    if (!isOwnedCookieStagePath(userDataPath, activeOrcaProfileId, partition, path)) {
      if (!knownPartitions.has(partition)) {
        completed.push(partition)
      }
      continue
    }
    try {
      if (!safeDirectory(dirname(path)) || !safeDatabase(path)) {
        continue
      }
    } catch {
      // Do not consume a stage whose ownership cannot be verified.
      continue
    }
    if (!knownPartitions.has(partition)) {
      // Dropping metadata must not orphan a plaintext cookie DB, even for an unknown format.
      unlinkStagedCookieDb(path)
      completed.push(partition)
      continue
    }
    const scopedPath = scopedPendingPath(pendingEntry)
    const stagedPath = typeof pendingEntry === 'string' ? pendingEntry : scopedPath
    // Leave unknown formats pending for a newer build.
    if (!stagedPath) {
      continue
    }
    if (!existsSync(stagedPath)) {
      completed.push(partition)
      continue
    }

    let expired = false
    try {
      const liveCookiesPath = partitionCookiesPath(userDataPath, partition)
      if (!liveCookiesPath) {
        continue
      }
      expired = Date.now() - statSync(stagedPath).mtimeMs >= 14 * 24 * 60 * 60 * 1_000
      mkdirSync(join(liveCookiesPath, '..'), { recursive: true })
      // A scoped stage is a complete image; copy it if no live DB exists to merge into.
      const liveCookiesExist = existsSync(liveCookiesPath)
      const markedScopedImage = isScopedStagedCookieImport(stagedPath)
      if (!markedScopedImage) {
        if (scopedPath) {
          throw new InvalidStagedCookieImportError(
            'Scoped cookie import is missing its scope marker'
          )
        }
        // Never replace the live jar with an unmarked legacy whole-image stage.
        if (!expired) {
          continue
        }
        unlinkStagedCookieDb(stagedPath)
        completed.push(partition)
        continue
      }
      if (liveCookiesExist) {
        // The scope marker can disappear before SQLite attaches the stage.
        if (!applyScopedStagedCookieImport(liveCookiesPath, stagedPath)) {
          continue
        }
      } else {
        copyFileSync(stagedPath, liveCookiesPath, constants.COPYFILE_EXCL)
        // Stale WAL/SHM sidecars would corrupt the replaced cookie DB.
        let sidecarCopyFailed = false
        for (const suffix of ['-wal', '-shm']) {
          try {
            unlinkSync(liveCookiesPath + suffix)
          } catch {}
          const stagingSidecar = stagedPath + suffix
          if (!existsSync(stagingSidecar)) {
            continue
          }
          try {
            copyFileSync(stagingSidecar, liveCookiesPath + suffix)
          } catch {
            sidecarCopyFailed = true
          }
        }
        if (sidecarCopyFailed) {
          throw new Error('Could not copy scoped cookie import sidecars')
        }
        removeCookieImportScopeMarker(liveCookiesPath)
      }
      consumeStagedCookieImport(stagedPath)
      completed.push(partition)
    } catch (error) {
      // Retry transient failures for fourteen days without persisting another lifetime field.
      if (isPermanentStagedCookieImportFailure(error) || expired) {
        unlinkStagedCookieDb(stagedPath)
        completed.push(partition)
      }
    }
  }
  return completed
}
