import { mkdir } from 'node:fs/promises'
import { join } from 'node:path'
import { secureSqlitePath } from './storage/secure-sqlite-files'

export function profileFolder(directory: string, name: 'loupist' | 'loupist-asset-cache') {
  return join(directory, name)
}

export async function ensureProfileFolder(directory: string) {
  const base = profileFolder(directory, 'loupist')
  await mkdir(base, { recursive: true, mode: 0o700 })
  await secureSqlitePath(base, 'directory')
  return base
}
