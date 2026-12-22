import { mkdir, chmod, lstat } from 'node:fs/promises'
import { hardenWindowsCredentialPath } from '../../shared/secure-storage/windows-credential-file-io'
import { requireThat } from './contract'
import { join } from 'node:path'

export function profileFolder(directory: string, name: 'loupist' | 'loupist-asset-cache') {
  return join(directory, name)
}

export async function ensureProfileFolder(directory: string) {
  const base = profileFolder(directory, 'loupist')
  await mkdir(base, { recursive: true, mode: 0o700 })
  const folder = await lstat(base)
  requireThat(folder.isDirectory(), 'unavailable')
  if (process.platform === 'win32') {
    requireThat(await hardenWindowsCredentialPath(base, true), 'unavailable')
  } else if ((folder.mode & 0o7777) !== 0o700) {
    await chmod(base, 0o700)
  }
  return base
}
