import { mkdir } from 'node:fs/promises'
import { isAbsolute, join } from 'node:path'
import {
  prepareSqliteDatabase,
  secureSidecars,
  secureSqlitePath
} from '../storage/secure-sqlite-files'
import Database from '../../sqlite/sync-database'
import { profileFolder } from '../profile-folders'

export async function openCache(
  directory: string,
  name: 'identity-hints-v1.sqlite' | 'openfigi-v3.sqlite' | 'curation-signals-v1.sqlite',
  initialize: (db: Database) => void
) {
  if (!isAbsolute(directory)) {
    throw new Error('Missing profile directory')
  }
  const folder = profileFolder(directory, 'loupist-asset-cache')
  await mkdir(folder, { recursive: true, mode: 0o700 })
  await secureSqlitePath(folder, 'directory')
  const path = join(folder, name)
  await prepareSqliteDatabase(path)
  const db = new Database(path, { fileMustExist: true })
  try {
    initialize(db)
    await secureSidecars(path)
    return db
  } catch (error) {
    db.close()
    throw error
  }
}
