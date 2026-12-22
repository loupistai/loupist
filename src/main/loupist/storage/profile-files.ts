import { chmod, lstat } from 'node:fs/promises'
import { reportSecurePathHardening } from '../../../shared/secure-storage/secure-path-hardening-report'
import {
  hardenWindowsCredentialPath,
  hardenWindowsSqliteSidecar
} from '../../../shared/secure-storage/windows-credential-file-io'
import { checkFormat } from '../sqlite-format'

export async function secure(path: string, kind: 'directory' | 'database' | 'sidecar') {
  if (process.platform === 'win32' && kind === 'sidecar') {
    // The last connection can unlink and recreate a WAL between any two ACL operations.
    for (let remaining = 3; remaining >= 0; remaining--) {
      const before = await lstat(path, { bigint: true })
      checkFormat(before.isFile() && before.nlink === 1n)
      const hardened = await hardenWindowsSqliteSidecar(path).catch((error: unknown) => {
        if (!remaining) {
          reportSecurePathHardening(path, 'apply', String(error))
        }
        return false
      })
      const after = await lstat(path, { bigint: true })
      checkFormat(after.isFile() && after.nlink === 1n)
      if (hardened && before.ino === after.ino && before.dev === after.dev) {
        return
      }
    }
    checkFormat(false)
  }
  const directory = kind === 'directory'
  const info = await lstat(path)
  // macOS can return a just-unlinked WAL sidecar with no remaining directory entries.
  if (kind === 'sidecar' && info.isFile() && info.nlink === 0) {
    return
  }
  checkFormat(directory ? info.isDirectory() : info.isFile() && info.nlink === 1)
  if (process.platform === 'win32') {
    checkFormat(await hardenWindowsCredentialPath(path, directory))
  } else {
    checkFormat(info.uid === process.getuid?.())
    const mode = directory ? 0o700 : 0o600
    if ((info.mode & 0o7777) !== mode) {
      await chmod(path, mode)
    }
  }
}
export async function present(path: string) {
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
