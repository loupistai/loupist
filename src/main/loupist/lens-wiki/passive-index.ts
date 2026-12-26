import type { DatabaseSync } from 'node:sqlite'
import { issuerIndexVersion } from '../asset-cache/issuers'
import { ensureIndex } from './index'
import type { LensLibrary } from './store'

// Passive lookups must never create files or share an index containing private notes.
type Index = { db: DatabaseSync; stamp: string; issuerVersion: string }
let unindexed: DatabaseSync | undefined
const passiveIndexes = new Map<string, Index>()
const localIndexes = new Map<string, Index>()

export function closeReadIndexes() {
  unindexed?.close()
  unindexed = undefined
  for (const indexes of [passiveIndexes, localIndexes]) {
    for (const { db } of indexes.values()) {
      db.close()
    }
    indexes.clear()
  }
}

export function readIndex(
  root: string,
  { library, stamp }: { library: LensLibrary; stamp: string },
  search: boolean,
  passive: boolean
) {
  const { DatabaseSync } = process.getBuiltinModule('node:sqlite')
  if (!search) {
    return (unindexed ??= new DatabaseSync(':memory:'))
  }
  const indexes = passive ? passiveIndexes : localIndexes
  const cached = indexes.get(root)
  const db = cached?.db ?? new DatabaseSync(':memory:')
  const issuerVersion = issuerIndexVersion()
  indexes.delete(root)
  if (cached?.stamp !== stamp || cached.issuerVersion !== issuerVersion) {
    try {
      ensureIndex(db, library, !passive)
    } catch (error) {
      db.close()
      throw error
    }
  }
  if (indexes.size >= 16) {
    const oldest = indexes.entries().next()
    if (!oldest.done) {
      const [key, index] = oldest.value
      index.db.close()
      indexes.delete(key)
    }
  }
  indexes.set(root, { db, stamp, issuerVersion })
  return db
}
