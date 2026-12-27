import { credentialFileExists } from '../../credentials/credential-file-io'
import { mkdir } from 'node:fs/promises'
import {
  credentialRootPath,
  loupistCredentialRoot
} from '../../credentials/loupist-credential-root'
import { join } from 'node:path'
import { orcaUserDir } from '../../credentials/orca-user-directory'

export const LEGACY_WORKSPACE_ID = 'legacy'

function getOrcaDir(): string {
  return credentialRootPath()
}

function getLegacyTokenPath(): string {
  return join(orcaUserDir(), 'linear-token.enc')
}

export function getLegacyViewerPath(): string {
  return join(orcaUserDir(), 'linear-viewer.json')
}

export function getWorkspaceFilePath(): string {
  return join(orcaUserDir(), 'linear-workspaces.json')
}

export async function getWorkspaceTokenDir(): Promise<string> {
  return join(await loupistCredentialRoot(), 'linear-tokens')
}

export function getWorkspaceTokenPath(workspaceId: string): string {
  if (workspaceId === LEGACY_WORKSPACE_ID) {
    return getLegacyTokenPath()
  }
  return join(
    getOrcaDir(),
    'linear-tokens',
    `${Buffer.from(workspaceId).toString('base64url')}.enc`
  )
}

// The login Connect Linear hands this Mac, next to the workspace's API key.
export function getWorkspaceLoginPath(workspaceId: string): string {
  return join(
    getOrcaDir(),
    'linear-tokens',
    `${Buffer.from(workspaceId).toString('base64url')}.login.enc`
  )
}

export async function ensureOrcaDir(): Promise<void> {
  const dir = await loupistCredentialRoot()
  if (!(await credentialFileExists(dir))) {
    await mkdir(dir, { recursive: true })
  }
}

export async function ensureWorkspaceTokenDir(): Promise<void> {
  const dir = await getWorkspaceTokenDir()
  if (!(await credentialFileExists(dir))) {
    await mkdir(dir, { recursive: true })
  }
}
