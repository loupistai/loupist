import type { DatabaseSync } from 'node:sqlite'
import { ensureIndex } from './index'
import type { LensLibrary } from './store'

// Passive lookups must never create files or share an index containing private notes.
type Index = { db: DatabaseSync; stamp: string }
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
  indexes.delete(root)
  if (cached?.stamp !== stamp) {
    try {
      ensureIndex(db, library, !passive)
    } catch (error) {
      db.close()
      throw error
    }
  }
  if (indexes.size >= 16) {
    const oldest = indexes.keys().next().value!
    indexes.get(oldest)?.db.close()
    indexes.delete(oldest)
  }
  indexes.set(root, { db, stamp })
  return db
}
