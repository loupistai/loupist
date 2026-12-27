import {
  restoreAgentCliLocks,
  clearPendingAgentCliLocks
} from './cloud-auth/profile-agent-cli-lock'
import { readFile } from 'node:fs/promises'
import type { OrcaProfileIndex } from '../../shared/orca-profiles/orca-profiles'
import { strictLocalProfile } from '../startup/desktop-runtime-policy'
import { normalizeProfileIndex } from './profile-index-schema'

import { getOrcaProfileIndexPath } from './profile-storage-paths'

type OwnedProfileIndexState = {
  indexPath: string
  index: OrcaProfileIndex | null
  ensuredProfileId: string | null
}

let owned: OwnedProfileIndexState | null = null

export function ownProfileIndexInThisProcess(userDataPath: string): void {
  observeProfileIndex(getOrcaProfileIndexPath(userDataPath))
  owned = {
    indexPath: getOrcaProfileIndexPath(userDataPath),
    index: null,
    ensuredProfileId: null
  }
}

export function releaseProfileIndexInThisProcess(): void {
  observeProfileIndex()
  owned = null
}

export function getOwnedState(indexPath: string): OwnedProfileIndexState | null {
  return owned?.indexPath === indexPath ? owned : null
}

export type IndexSnapshot = { primary: OrcaProfileIndex | null; index: OrcaProfileIndex | null }

let observed: { path: string; copies?: string } | undefined

export function observeProfileIndex(path?: string): void {
  observed = strictLocalProfile() && path ? { path } : undefined
}

export function recordIndexWrite(path: string, index: OrcaProfileIndex, rotated: boolean): void {
  clearPendingAgentCliLocks(path)
  if (observed?.path === path && observed.copies) {
    const [primary, backup]: unknown[] = JSON.parse(observed.copies)
    observed.copies = JSON.stringify([index, rotated ? primary : backup])
  }
}

export function parseIndexCopy(contents: string): unknown {
  try {
    return JSON.parse(contents)
  } catch {
    return null
  }
}

export function checkProfileIndexCopies(
  path: string,
  copies: unknown[],
  expected?: OrcaProfileIndex | null,
  allowDamaged = false
): IndexSnapshot {
  const primary = normalizeProfileIndex(copies[0])
  const strict = strictLocalProfile()
  const backup = strict || !primary ? normalizeProfileIndex(copies[1]) : null
  const index = primary ?? backup
  restoreAgentCliLocks(path, index)
  if (strict) {
    if (!allowDamaged && !index && copies.some((copy) => copy !== undefined)) {
      throw new Error(`Could not read active profile index ${path}`)
    }
    if (observed?.path === path) {
      const fingerprint = JSON.stringify(copies)
      if (observed.copies !== undefined && observed.copies !== fingerprint) {
        throw new Error('The profile index changed. Reopen Loupist before continuing.')
      }
      observed.copies = fingerprint
    }
    if (expected !== undefined && JSON.stringify(index) !== JSON.stringify(expected)) {
      throw new Error('The profile index changed. Reopen Loupist before continuing.')
    }
  }
  return { primary, index }
}

export async function readIndexSnapshot(path: string): Promise<IndexSnapshot> {
  const copies: unknown[] = []
  for (const file of [path, `${path}.bak`]) {
    try {
      copies.push(parseIndexCopy(await readFile(file, 'utf8')))
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
        throw error
      }
      copies.push(undefined)
    }
  }
  return checkProfileIndexCopies(path, copies)
}
