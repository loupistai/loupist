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
import { removeFileWithWindowsRetry } from '../../../shared/file-write/windows-retry-file-operations'
import { verify, indexFile, sessionKey } from '../../../shared/loupist/upgrade/compatibility'
import { entry, list } from '../../../shared/loupist/upgrade/inventory'
import { renameDurableSync, syncDirectoryDurablySync } from '../../filesystem/durable-file-write'
import { writeProfileStateDatabaseSnapshotAsync } from '../../persistence/profile-state/database/profile-state-database-snapshot'
import Database from '../../sqlite/sync-database'

export type Image = {
  key: string
  before: string | null
  wal: string | null
  journal?: string
  saved: string | null
}
export type Change = Image & { after: string | null }

export function objectPath(root: string, key: string) {
  return join(root, createHash('sha256').update(key).digest('hex').slice(0, 32))
}

export function temporaryPath(parent: string) {
  return join(parent, `.${randomUUID().slice(0, 16)}.tmp`)
}

export function pathFor(root: string, key: string) {
  verify(
    key === indexFile ||
      key === `${indexFile}.bak` ||
      key === 'host-installation.json' ||
      key === 'orca-data.json' ||
      key === '.orca/keybindings.json' ||
      key === '.loupist/keybindings.json' ||
      /^profile-move-intents\/[a-f0-9-]{36}\.json$/.test(key) ||
      /^profiles\/[A-Za-z0-9][A-Za-z0-9_-]{0,127}\/(?:profile-state\.db(?:\.authority)?|orca-data\.json(?:\.sqlite-export\.1\.json)?|(?:charts-v1|loupist)\.sqlite|(?:aie|loupist)(?:-asset-cache|-watchlists)?\/.+)$/.test(
        key
      )
  )
  return checkedPath(root, key)
}

export function checkedPath(root: string, key: string) {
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

export async function secureDirectory(path: string) {
  directory(path)
  if (process.platform === 'win32') {
    const { hardenWindowsCredentialPath } =
      await import('../../../shared/secure-storage/windows-credential-file-io')
    verify(await hardenWindowsCredentialPath(path, true))
  } else {
    verify((entry(path, true)!.mode & 0o077) === 0)
  }
}

export async function secureFile(path: string) {
  verify(entry(path))
  if (process.platform === 'win32') {
    const { hardenWindowsCredentialPath } =
      await import('../../../shared/secure-storage/windows-credential-file-io')
    verify(await hardenWindowsCredentialPath(path, false))
  } else {
    verify((entry(path)!.mode & 0o077) === 0)
  }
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
  const tmp = temporaryPath(dirname(path))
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
  // SQLite may leave a zeroed PERSIST journal after a successful read.
  if (staged && entry(`${path}-journal`)) {
    const fd = openSync(`${path}-journal`, 'r')
    try {
      const header = Buffer.alloc(8)
      readSync(fd, header)
      verify(header.every((byte) => !byte))
    } finally {
      closeSync(fd)
    }
    removeFileWithWindowsRetry(`${path}-journal`)
  }
  for (const suffix of ['-wal', '-shm', '-journal']) {
    verify(!entry(path + suffix))
  }
}

export function identify(root: string, key: string) {
  const path = pathFor(root, key)
  const before = hash(path)
  let wal: string | null = null
  let journal: string | undefined
  if (sqlite(key)) {
    entry(`${path}-shm`)
    if (entry(`${path}-wal`)?.size) {
      wal = hash(`${path}-wal`)
      verify(before && wal)
    }
    if (entry(`${path}-journal`)?.size) {
      journal = hash(`${path}-journal`) ?? undefined
      verify(before && journal && !wal)
    }
  }
  return { key, before, wal, journal }
}

export function reserveSpace(root: string, keys: string[]) {
  const info = statfsSync(root)
  let bytes = 0
  for (const key of keys) {
    const path = pathFor(root, key)
    bytes += entry(path)?.size ?? 0
    if (sqlite(key)) {
      bytes += entry(`${path}-wal`)?.size ?? 0
      bytes += entry(`${path}-journal`)?.size ?? 0
    }
  }
  verify(info.bavail * info.bsize >= bytes * 4 + 16 * 1024 * 1024)
}

export async function backup(root: string, objects: string, key: string): Promise<Image> {
  const original = identify(root, key)
  const path = pathFor(root, key)
  const target = objectPath(objects, key)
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
  if (original.journal) {
    clone(path, target)
    clone(`${path}-journal`, `${target}-journal`)
    verify(hash(`${target}-journal`) === original.journal)
  } else if (
    sqlite(key) &&
    statSync(path).size &&
    process.platform === 'win32' &&
    path.length >= 240
  ) {
    // SQLite's default Windows VFS cannot open some live MSIX paths.
    clone(path, target)
    if (original.wal) {
      clone(`${path}-wal`, `${target}-wal`)
      verify(hash(`${target}-wal`) === original.wal)
    }
    validateDatabase(target, true)
    sealFile(target)
  } else if (sqlite(key) && statSync(path).size) {
    const db = new Database(path, { readonly: true, fileMustExist: true })
    try {
      db.exec('PRAGMA trusted_schema=OFF')
      await writeProfileStateDatabaseSnapshotAsync(db, target, {
        temporaryPath: temporaryPath(objects),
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
      ((sqlite(key) && !original.journal) || saved === original.before) &&
      original.before === latest.before &&
      original.wal === latest.wal &&
      original.journal === latest.journal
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
