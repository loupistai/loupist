import { atStorageStage } from './stage'
import { chmod, lstat, open } from 'node:fs/promises'
import { reportSecurePathHardening } from '../../../shared/secure-storage/secure-path-hardening-report'
import {
  hardenWindowsCredentialPath,
  hardenWindowsSqliteSidecar
} from '../../../shared/secure-storage/windows-credential-file-io'
import { checkDatabasePath, checkFormat, openAfterCreation, sqliteSidecars } from '../sqlite-format'

type SqlitePathKind = 'directory' | 'database' | 'sidecar'

export function needsShortWindowsPath(path: string, kind: 'database' | 'temporary-parent') {
  // Publication also needs space for the temporary filename before the journal suffix.
  return process.platform === 'win32' && path.length >= (kind === 'temporary-parent' ? 220 : 240)
}

export async function hardenWindowsSqlitePath(path: string, kind: SqlitePathKind) {
  if (kind !== 'sidecar') {
    return hardenWindowsCredentialPath(path, kind === 'directory')
  }
  // The last connection can unlink and recreate a WAL between any two ACL operations.
  for (let remaining = 3; remaining >= 0; remaining--) {
    const before = await lstat(path, { bigint: true })
    if (!before.isFile() || before.nlink !== 1n) {
      return false
    }
    const hardened = await hardenWindowsSqliteSidecar(path).catch((error: unknown) => {
      if (!remaining) {
        reportSecurePathHardening(path, 'apply', String(error))
      }
      return false
    })
    const after = await lstat(path, { bigint: true })
    if (!after.isFile() || after.nlink !== 1n) {
      return false
    }
    if (
      hardened &&
      before.ino === after.ino &&
      before.dev === after.dev &&
      before.birthtimeNs === after.birthtimeNs
    ) {
      return true
    }
  }
  return false
}

export async function secureSqlitePath(path: string, kind: SqlitePathKind) {
  try {
    await hardenPath(path, kind)
  } catch (error) {
    atStorageStage(error, kind === 'sidecar' ? 'sidecar' : 'acl')
  }
}

async function hardenPath(path: string, kind: SqlitePathKind) {
  if (process.platform === 'win32' && kind === 'sidecar') {
    checkFormat(await hardenWindowsSqlitePath(path, kind))
    return
  }
  const directory = kind === 'directory'
  const info = await lstat(path)
  // macOS can return a just-unlinked WAL sidecar with no remaining directory entries.
  if (kind === 'sidecar' && info.isFile() && info.nlink === 0) {
    return
  }
  checkFormat(directory ? info.isDirectory() : info.isFile() && info.nlink === 1)
  if (process.platform === 'win32') {
    checkFormat(await hardenWindowsSqlitePath(path, kind))
  } else {
    checkFormat(info.uid === process.getuid?.())
    const mode = directory ? 0o700 : 0o600
    if ((info.mode & 0o7777) !== mode) {
      await chmod(path, mode)
    }
  }
}

async function present(path: string) {
  return lstat(path).then(
    () => true,
    (error: NodeJS.ErrnoException) => {
      if (error.code !== 'ENOENT') {
        throw error
      }
      return false
    }
  )
}

export async function ensureDatabaseFile(path: string) {
  if (!(await present(path))) {
    try {
      await (await open(path, 'wx', 0o600)).close()
    } catch (error) {
      if (!(error instanceof Error && 'code' in error && error.code === 'EEXIST')) {
        throw error
      }
    }
  }
  await secureSqlitePath(path, 'database')
}

export async function secureSidecars(path: string) {
  for (const suffix of sqliteSidecars) {
    try {
      await secureSqlitePath(path + suffix, 'sidecar')
    } catch (error) {
      // Only live databases can lose a sidecar to a concurrent close.
      if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) {
        throw error
      }
    }
  }
}

export async function prepareSqliteDatabase(path: string) {
  try {
    await openAfterCreation(path, () => checkDatabasePath(path), { wal: true })
  } catch (error) {
    atStorageStage(error, 'sidecar')
  }
  try {
    await ensureDatabaseFile(path)
  } catch (error) {
    atStorageStage(error, 'file_creation')
  }
  await secureSidecars(path)
}
