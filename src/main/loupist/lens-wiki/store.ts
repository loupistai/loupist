import { closeIssuers } from '../asset-cache/issuers'
import { sqlitePath } from '../../../shared/filesystem/sqlite-path'
import { lstatSync } from 'node:fs'
import { isMainThread } from 'node:worker_threads'
import { join } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import { LoupistDomainError } from '../../../shared/loupist/domain-error'
import { manifestFile, readManifest } from './probe'
import { commit, lensRoot, readFile, prepareLensIndex } from './files'
import { passiveIndex } from './passive-index'
import { ensureIndex } from './index'
import { visitFiles, recordHeads, decode, encode, readTree, type LensLibrary } from './store-codec'
export { decode, encode, readTree, readRules, lensExists, type LensLibrary } from './store-codec'

type Snapshot = { stamp: string; library: LensLibrary; index?: DatabaseSync }
const snapshots = new Map<string, Snapshot>()
function fileStamp(root: string) {
  if (!lensRoot(root, false)) {
    return ''
  }
  const stamps: string[] = []
  if (lstatSync(join(root, '.transaction.json'), { throwIfNoEntry: false })) {
    throw new LoupistDomainError('lens_file_changed')
  }
  visitFiles(root, (path) => {
    const file = lstatSync(join(root, path), { bigint: true, throwIfNoEntry: false })
    if (file && (!file.isFile() || file.nlink !== 1n)) {
      throw new LoupistDomainError('unsafe_lens_file')
    }
    if (file) {
      stamps.push([path, file.dev, file.ino, file.size, file.mtimeNs, file.ctimeNs].join(':'))
    }
  })
  return stamps.join('|')
}
function evict(root: string) {
  snapshots.get(root)?.index?.close()
  snapshots.delete(root)
}
export function closeLens() {
  closeIssuers()
  for (const root of snapshots.keys()) {
    evict(root)
  }
  for (const { db } of connections.values()) {
    db.close()
  }
  connections.clear()
}
export function readLens<T>(
  root: string,
  fn: (lib: LensLibrary, db: DatabaseSync) => T,
  options: { history: boolean | string; search: boolean; passive: boolean }
): T {
  const { history, search, passive } = options
  if (
    !passive &&
    lensRoot(root, false) &&
    lstatSync(join(root, '.transaction.json'), { throwIfNoEntry: false })
  ) {
    const db = writer(prepareLensIndex(root))
    db.exec('PRAGMA trusted_schema=OFF; PRAGMA busy_timeout=5000; BEGIN IMMEDIATE')
    try {
      commit(root)
      db.exec('COMMIT')
    } finally {
      if (db.isTransaction) {
        db.exec('ROLLBACK')
      }
      if (isMainThread) {
        db.close()
      }
    }
  }
  const stamp = fileStamp(root)
  let cached = snapshots.get(root)
  if (!cached || cached.stamp !== stamp || history) {
    const library = stamp ? decode(readTree(root, history)) : decode(new Map())
    if (fileStamp(root) !== stamp) {
      throw new LoupistDomainError('lens_file_changed')
    }
    cached = { stamp, library }
    if (!history) {
      evict(root)
      if (snapshots.size >= 16) {
        evict(snapshots.keys().next().value!)
      }
      snapshots.set(root, cached)
    }
  }
  const { library } = cached
  if (!search || passive) {
    return fn(library, passiveIndex(root, library, search))
  }
  if (!cached.index) {
    const { DatabaseSync } = process.getBuiltinModule('node:sqlite')
    const db = new DatabaseSync(':memory:')
    try {
      ensureIndex(db, library)
    } catch (error) {
      db.close()
      throw error
    }
    cached.index = db
  }
  return fn(library, cached.index)
}

const connections = new Map<string, { db: DatabaseSync; ino: bigint; dev: bigint }>()
function writer(path: string) {
  const old = connections.get(path)
  if (old) {
    const file = lstatSync(path, { bigint: true, throwIfNoEntry: false })
    if (file && old.ino === file.ino && old.dev === file.dev) {
      return old.db
    }
    old.db.close()
    connections.delete(path)
  }
  if (connections.size >= 16) {
    const oldest = connections.keys().next().value!
    connections.get(oldest)!.db.close()
    connections.delete(oldest)
  }
  const { DatabaseSync } = process.getBuiltinModule('node:sqlite')
  const db = new DatabaseSync(sqlitePath(path))
  const { ino, dev } = lstatSync(path, { bigint: true })
  if (!isMainThread) {
    connections.set(path, { db, ino, dev })
  }
  return db
}

export function writeLens<T>(
  root: string,
  fn: (library: LensLibrary, db: DatabaseSync) => T,
  beforeCommit?: () => void
): T {
  lensRoot(root)
  readManifest(readFile(join(root, manifestFile)))
  const path = prepareLensIndex(root)
  evict(root)
  const db = writer(path)
  try {
    db.exec('PRAGMA trusted_schema=OFF; PRAGMA busy_timeout=5000; BEGIN IMMEDIATE')
    commit(root)
    const original = readTree(root)
    const library = decode(original)
    recordHeads(library)
    const observed = new Map(library.revisions.map((p) => [p.id, p]))
    ensureIndex(db, library)
    const result = fn(library, db)
    recordHeads(library)
    const next = encode(library, original, observed)
    ensureIndex(db, library)
    beforeCommit?.()
    commit(root, original, next)
    db.exec('COMMIT')
    return result
  } finally {
    if (db.isTransaction) {
      db.exec('ROLLBACK')
    }
    if (isMainThread) {
      db.close()
    }
  }
}
export { writeLens as withLens }

export function readLensSnapshot(root: string) {
  if (!lensRoot(root, false)) {
    return decode(new Map())
  }
  if (readFile(join(root, '.transaction.json')) !== undefined) {
    throw new LoupistDomainError('lens_file_changed')
  }
  return decode(readTree(root))
}
