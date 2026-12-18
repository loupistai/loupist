import { randomUUID } from 'node:crypto'
import { join, dirname } from 'node:path'
import { unlinkSync } from 'node:fs'
import { verify } from '../../../shared/loupist/upgrade/compatibility'
import { entry } from '../../../shared/loupist/upgrade/inventory'
import { renameDurableSync, syncDirectoryDurablySync } from '../../filesystem/durable-file-write'
import { clone, directory, hash, identify, pathFor, sqlite, type Change } from './snapshot'

export function remove(path: string) {
  if (entry(path)) {
    unlinkSync(path)
    syncDirectoryDurablySync(dirname(path))
  }
}

function state(root: string, change: Change) {
  const { before, wal } = identify(root, change.key)
  if (before === change.after && !wal) {
    return 'published'
  }
  if (before === change.saved && !wal) {
    return 'restored'
  }
  // An interruption can leave the old main after we retired its sealed WAL.
  verify(before === change.before && (!wal || wal === change.wal))
  return wal === change.wal ? 'original' : 'detached'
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
  const temporary = join(directory(dirname(path)), `.${randomUUID()}.upgrade`)
  try {
    if (expected) {
      clone(pathFor(source, change.key), temporary)
      verify(hash(temporary) === expected)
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
    } else {
      remove(path)
    }
    verify(hash(path) === expected)
  } finally {
    remove(temporary)
  }
}
