import type { lstatSync } from 'node:fs'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import {
  checkLoupistDirectory,
  checkLoupistDirectorySync
} from '../../shared/app-lifecycle/identity/loupist-profile'
import { profileStateRoot } from '../bots/profile-state-root'
import { inCredentialFileOrder } from './credential-file-io'

const label = 'Loupist credentials directory'

// Pure path construction for queue keys. Check the directory inside the queue before using it.
export function credentialRootPath(): string {
  return join(profileStateRoot(), 'credentials')
}

export async function loupistCredentialRoot(): Promise<string> {
  const root = credentialRootPath()
  await checkCredentialDirectory(root)
  return root
}

export async function checkCredentialDirectory(root: string): Promise<void> {
  await checkLoupistDirectory(dirname(root))
  await checkLoupistDirectory(root, label)
}

export async function checkLoupistCredentialPath(path: string): Promise<void> {
  const root = await loupistCredentialRoot()
  const child = relative(root, path)
  if (
    root !== credentialRootPath() ||
    !isAbsolute(path) ||
    path !== resolve(path) ||
    !child ||
    child === '..' ||
    child.startsWith(`..${sep}`) ||
    isAbsolute(child)
  ) {
    throw new Error('Refusing a credential path outside the active Loupist profile')
  }
  let directory = root
  for (const part of child.split(sep).slice(0, -1)) {
    directory = join(directory, part)
    await checkLoupistDirectory(directory, label)
  }
}

export function checkCredentialDirectorySync(
  directory: string,
  inspect: typeof lstatSync,
  level: 'root' | 'child' = 'root'
): void {
  const root = level === 'child' ? dirname(directory) : directory
  const entries = [dirname(root), root]
  if (level === 'child') {
    entries.push(directory)
  }
  for (const entry of entries) {
    checkLoupistDirectorySync(entry, inspect, entry === root ? label : undefined)
  }
}

export function inLoupistCredentialOrder<T>(key: string, run: () => Promise<T>): Promise<T> {
  return inCredentialFileOrder(key, async () => {
    await checkLoupistCredentialPath(key)
    return run()
  })
}
