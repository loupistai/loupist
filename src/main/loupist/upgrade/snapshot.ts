import { createHash, randomUUID } from 'node:crypto'
import {
  chmodSync,
  closeSync,
  constants,
  copyFileSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readSync,
  statfsSync,
  rmSync,
  statSync,
  writeFileSync
} from 'node:fs'
import { dirname, join } from 'node:path'
import { verify, indexFile, sessionKey } from '../../../shared/loupist/upgrade/compatibility'
import { entry, list } from '../../../shared/loupist/upgrade/inventory'
import { renameDurableSync, syncDirectoryDurablySync } from '../../filesystem/durable-file-write'
import { writeProfileStateDatabaseSnapshotAsync } from '../../persistence/profile-state/database/profile-state-database-snapshot'
import Database from '../../sqlite/sync-database'

export type Image = { key: string; before: string | null; wal: string | null; saved: string | null }
export type Change = Image & { after: string | null }

export function pathFor(root: string, key: string) {
  verify(
    key === indexFile ||
      key === `${indexFile}.bak` ||
      key === 'orca-data.json' ||
      key === '.orca/keybindings.json' ||
      key === '.loupist/keybindings.json' ||
      /^profile-move-intents\/[a-f0-9-]{36}\.json$/.test(key) ||
      /^profiles\/[A-Za-z0-9][A-Za-z0-9_-]{0,127}\/(?:profile-state\.db(?:\.authority)?|orca-data\.json(?:\.sqlite-export\.1\.json)?|(?:charts-v1|loupist)\.sqlite|(?:aie|loupist)(?:-asset-cache|-watchlists)?\/.+)$/.test(
        key
      )
  )
  const parts = key.split('/')
  let parent = root
  for (const part of parts) {
    verify(part && !/[\\:\0]/.test(part) && !/^\.{1,2}$/.test(part) && !/[ .]$/.test(part))
    entry(parent, true)
    parent = join(parent, part)
  }
  return parent
}

export function directory(path: string) {
  if (!entry(path, true)) {
    mkdirSync(path, { recursive: true, mode: 0o700 })
    syncDirectoryDurablySync(dirname(path))
  }
  verify(entry(path, true))
  return path
}

export function hash(path: string): string | null {
  if (!entry(path)) {
    return null
  }
  const h = createHash('sha256')
  const fd = openSync(path, 'r')
  try {
    const block = Buffer.allocUnsafe(128 * 1024)
    for (;;) {
      const n = readSync(fd, block, 0, block.length, null)
      if (!n) {
        break
      }
      h.update(block.subarray(0, n))
    }
    return h.digest('hex')
  } finally {
    closeSync(fd)
  }
}

export function sealFile(path: string) {
  verify(entry(path))
  if (process.platform !== 'win32') {
    chmodSync(path, 0o600)
  }
  const fd = openSync(path, 'r+')
  try {
    fsyncSync(fd)
  } finally {
    closeSync(fd)
  }
  syncDirectoryDurablySync(dirname(path))
}

export function atomic(path: string, value: unknown) {
  directory(dirname(path))
  const tmp = join(dirname(path), `${randomUUID()}.tmp`)
  writeFileSync(tmp, JSON.stringify(value), { flag: 'wx', mode: 0o600, flush: true })
  renameDurableSync(tmp, path)
}

export function clone(from: string, to: string) {
  directory(dirname(to))
  copyFileSync(from, to, constants.COPYFILE_EXCL | constants.COPYFILE_FICLONE)
  sealFile(to)
}

export function sqlite(key: string) {
  return /\.(?:db|sqlite)$/.test(key)
}

export function validateDatabase(path: string, staged = false) {
  const db = new Database(path, { fileMustExist: true, readonly: !staged })
  try {
    db.exec('PRAGMA trusted_schema=OFF')
    if (staged) {
      verify(db.pragma('journal_mode=DELETE', { simple: true }) === 'delete')
    }
    verify(
      db.pragma('quick_check', { simple: true }) === 'ok' &&
        !db.prepare('PRAGMA foreign_key_check').get()
    )
  } finally {
    db.close()
  }
  for (const suffix of ['-wal', '-shm', '-journal']) {
    verify(!entry(path + suffix))
  }
}

function walHash(path: string) {
  verify(!entry(`${path}-journal`)?.size)
  entry(`${path}-shm`)
  return entry(`${path}-wal`)?.size ? hash(`${path}-wal`) : null
}

export function identify(root: string, key: string) {
  const path = pathFor(root, key)
  const before = hash(path)
  const wal = sqlite(key) ? walHash(path) : null
  verify(before || !wal)
  return { key, before, wal }
}

export function reserveSpace(root: string, keys: string[]) {
  const info = statfsSync(root)
  let bytes = 0
  for (const key of keys) {
    const path = pathFor(root, key)
    bytes += entry(path)?.size ?? 0
    if (sqlite(key)) {
      bytes += entry(`${path}-wal`)?.size ?? 0
    }
  }
  verify(info.bavail * info.bsize >= bytes * 4 + 16 * 1024 * 1024)
}

export async function backup(root: string, objects: string, key: string): Promise<Image> {
  const original = identify(root, key)
  const path = pathFor(root, key)
  const target = pathFor(objects, key)
  if (original.before === null) {
    return { ...original, saved: null }
  }
  if (/\/(?:knowledge-v1|changes)\.sqlite$/.test(key) || key.endsWith('/loupist.sqlite')) {
    const { pinKnowledgeFile } = await import('../knowledge-files')
    const lease = pinKnowledgeFile(path)
    try {
      lease.check()
    } finally {
      lease.close()
    }
  } else if (/-watchlists\/[a-f0-9]{64}\.json$/.test(key) && process.platform !== 'win32') {
    verify(!(statSync(path).mode & 0o077))
  }
  directory(dirname(target))
  if (sqlite(key) && statSync(path).size) {
    const db = new Database(path, { readonly: true, fileMustExist: true })
    try {
      db.exec('PRAGMA trusted_schema=OFF')
      await writeProfileStateDatabaseSnapshotAsync(db, target, {
        validateStagedSnapshot: validateDatabase
      })
    } finally {
      db.close()
    }
  } else {
    clone(path, target)
  }
  const saved = hash(target)
  const latest = identify(root, key)
  verify(
    saved &&
      (sqlite(key) || saved === original.before) &&
      original.before === latest.before &&
      original.wal === latest.wal
  )
  return { ...original, saved }
}

export function retain(control: string, current: string) {
  const backups = join(control, 'backups')
  const sessions = join(control, 'sessions')
  const completed = list(backups)
    .filter((id) => sessionKey.test(id) && id !== current)
    .flatMap((id) => {
      const folder = join(sessions, id)
      if (!entry(folder, true)) {
        return []
      }
      const stamp = entry(join(folder, 'complete.json'))
      return stamp ? [{ id, time: stamp.mtimeMs }] : []
    })
    .sort((a, b) => b.time - a.time)
  for (const [i, { id, time }] of completed.entries()) {
    if (i === 0 && Date.now() - time < 14 * 86400000) {
      continue
    }
    for (const group of [backups, sessions]) {
      const path = join(group, id)
      if (entry(path, true)) {
        rmSync(path, { recursive: true })
      }
    }
  }
}
