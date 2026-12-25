import { chmod, lstat, mkdir, open } from 'node:fs/promises'
import { isAbsolute, join } from 'node:path'
import { hardenWindowsCredentialPath } from '../../../shared/secure-storage/windows-credential-file-io'
import Database from '../../sqlite/sync-database'
import { profileFolder } from '../profile-folders'
import { checkDatabasePath, openAfterCreation } from '../sqlite-format'
async function secure(path: string, directory: boolean) {
  const stat = await lstat(path)
  if (directory ? !stat.isDirectory() : !stat.isFile() || stat.nlink !== 1) {
    throw new Error('Unsafe asset cache path')
  }
  if (process.platform === 'win32') {
    if (!(await hardenWindowsCredentialPath(path, directory))) {
      throw new Error('Asset cache permissions unavailable')
    }
  } else {
    await chmod(path, directory ? 0o700 : 0o600)
  }
}

export async function openCache(
  directory: string,
  name: 'identity-hints-v1.sqlite' | 'openfigi-v3.sqlite' | 'curation-signals-v1.sqlite'
) {
  if (!isAbsolute(directory)) {
    throw new Error('Missing profile directory')
  }
  const folder = profileFolder(directory, 'loupist-asset-cache')
  await mkdir(folder, { recursive: true, mode: 0o700 })
  await secure(folder, true)
  const path = join(folder, name)
  await openAfterCreation(path, () => checkDatabasePath(path), { wal: true })
  try {
    const file = await open(path, 'wx', 0o600)
    await file.close()
  } catch (error) {
    if (!(error instanceof Error && 'code' in error && error.code === 'EEXIST')) {
      throw error
    }
  }
  await secure(path, false)
  return new Database(path, { fileMustExist: true })
}
