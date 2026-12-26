import { join, dirname } from 'node:path'
import { needsShortWindowsPath } from '../storage/secure-sqlite-files'
import { removeFileWithWindowsRetry } from '../../../shared/file-write/windows-retry-file-operations'
import { upgradeDirectory, verify } from '../../../shared/loupist/upgrade/compatibility'
import { entry } from '../../../shared/loupist/upgrade/inventory'
import { renameDurableSync, syncDirectoryDurablySync } from '../../filesystem/durable-file-write'
import {
  clone,
  directory,
  hash,
  identify,
  pathFor,
  sqlite,
  secureDirectory,
  secureFile,
  temporaryPath,
  type Change
} from './snapshot'

export function remove(path: string) {
  if (entry(path)) {
    removeFileWithWindowsRetry(path)
    syncDirectoryDurablySync(dirname(path))
  }
}

function state(root: string, change: Change) {
  const { before, wal, journal } = identify(root, change.key)
  if (before === change.after && !wal && !journal) {
    return 'published'
  }
  if (before === change.saved && !wal && !journal && !change.journal) {
    return 'restored'
  }
  // An interruption can leave the old main after we retired its sealed sidecar.
  verify(
    before === change.before &&
      (!wal || wal === change.wal) &&
      (!journal || journal === change.journal)
  )
  return wal === change.wal && journal === change.journal ? 'original' : 'detached'
}

export function verifyPublished(root: string, changes: Change[]) {
  for (const change of changes) {
    const live = identify(root, change.key)
    verify(live.before === change.after && !live.wal && !live.journal)
  }
}

const protectedStore = /\/(?:changes|knowledge-v1|loupist)\.sqlite$/

export async function protectNewStore(root: string, change: Change) {
  if (process.platform === 'win32' && change.after && protectedStore.test(change.key)) {
    await secureDirectory(dirname(pathFor(root, change.key)))
  }
}

export async function protectStoreFile(root: string, change: Change, restore = false) {
  const expected = restore ? change.saved : change.after
  if (process.platform !== 'win32' || !expected || !protectedStore.test(change.key)) {
    return
  }
  const path = pathFor(root, change.key)
  await secureDirectory(dirname(path))
  await secureFile(path, 'database')
  if (restore && change.journal && entry(`${path}-journal`)) {
    await secureFile(`${path}-journal`, 'sidecar')
  }
}

export function replace(
  root: string,
  source: string,
  change: Change,
  restore: boolean,
  check: () => void,
  beforeReplace?: () => void
) {
  const current = state(root, change)
  if (restore ? current === 'restored' || current === 'original' : current === 'published') {
    return
  }
  const path = pathFor(root, change.key)
  const expected = restore ? change.saved : change.after
  const parent = directory(dirname(path))
  const temporary = temporaryPath(
    needsShortWindowsPath(parent, 'temporary-parent') ? join(root, upgradeDirectory) : parent
  )
  const journal = restore && change.journal
  try {
    if (expected) {
      clone(source, temporary)
      verify(hash(temporary) === expected)
      if (journal) {
        clone(`${source}-journal`, `${temporary}-journal`)
        verify(hash(`${temporary}-journal`) === journal)
      }
    }
    check()
    verify(state(root, change) === current)
    beforeReplace?.()
    if (sqlite(change.key)) {
      for (const suffix of ['-shm', '-wal', '-journal']) {
        remove(path + suffix)
      }
    }
    if (expected) {
      renameDurableSync(temporary, path)
      if (journal) {
        renameDurableSync(`${temporary}-journal`, `${path}-journal`)
      }
    } else {
      remove(path)
    }
    verify(hash(path) === expected)
  } finally {
    remove(temporary)
    if (journal) {
      remove(`${temporary}-journal`)
    }
  }
}
