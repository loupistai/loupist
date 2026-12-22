import type { DatabaseSync } from 'node:sqlite'
import { ensureIndex } from './index'
import type { LensLibrary } from './store'

// Passive lookups must never create files or index private notes.
let unindexed: DatabaseSync | undefined
const passiveIndexes = new Map<string, DatabaseSync>()
export function passiveIndex(root: string, library: LensLibrary, search: boolean) {
  const { DatabaseSync } = process.getBuiltinModule('node:sqlite')
  if (!search) {
    return (unindexed ??= new DatabaseSync(':memory:'))
  }
  const db = passiveIndexes.get(root) ?? new DatabaseSync(':memory:')
  passiveIndexes.delete(root)
  try {
    ensureIndex(db, library, false)
  } catch (error) {
    db.close()
    throw error
  }
  if (passiveIndexes.size >= 16) {
    const oldest = passiveIndexes.keys().next().value!
    passiveIndexes.get(oldest)?.close()
    passiveIndexes.delete(oldest)
  }
  passiveIndexes.set(root, db)
  return db
}
