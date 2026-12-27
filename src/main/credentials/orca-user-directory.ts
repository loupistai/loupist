import { mkdir } from 'node:fs/promises'
import {
  checkCredentialDirectory,
  credentialRootPath,
  loupistCredentialRoot
} from './loupist-credential-root'

export const orcaUserDir = credentialRootPath

export async function ensureOrcaUserDir(): Promise<void> {
  const root = await loupistCredentialRoot()
  await mkdir(root, { recursive: true, mode: 0o700 })
  await checkCredentialDirectory(root)
  if (root !== credentialRootPath()) {
    throw new Error('The active Loupist profile changed while saving credentials.')
  }
}
