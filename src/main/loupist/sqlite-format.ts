import { atStorageStage } from './storage/stage'
import { lstatSync, type Stats } from 'node:fs'
import { setTimeout as delay } from 'node:timers/promises'
import type Database from '../sqlite/sync-database'

export const sqliteSidecars = ['-wal', '-shm', '-journal'] as const

type Format = {
  application: number
  version: number
  maintenance?: boolean
  maintenanceFrom?: number
  create?: (db: Database) => void
  schema: Record<string, string>
  verify: (db: Database, present: ReadonlySet<string>) => void
}

export function checkFormat(valid: unknown): asserts valid {
  if (!valid) {
    throw new Error('Unsupported or damaged database')
  }
}

const stat = (file: string) => lstatSync(file, { throwIfNoEntry: false })

class PendingCreation extends Error {
  constructor(readonly main: Stats) {
    super('Unsupported or damaged database')
  }
}

function sameDatabase(path: string, main: Stats) {
  const file = stat(path)
  checkFormat(
    file !== undefined &&
      file.isFile() &&
      file.nlink === 1 &&
      file.dev === main.dev &&
      file.ino === main.ino &&
      file.birthtimeMs === main.birthtimeMs
  )
  return file
}

// A missing or empty main file cannot establish ownership of existing recovery data.
export function checkDatabasePath(path: string) {
  if (path === ':memory:') {
    return
  }
  let main: Stats | undefined
  try {
    main = stat(path)
    checkFormat(!main || (main.isFile() && main.nlink === 1))
  } catch (error) {
    atStorageStage(error, 'file_identity')
  }
  for (const suffix of sqliteSidecars) {
    const sidecar = stat(`${path}${suffix}`)
    if (!sidecar || (sidecar.isFile() && sidecar.nlink === 0)) {
      continue
    }
    checkFormat(sidecar.isFile() && sidecar.nlink === 1)
    // A peer can create the database or finish its first commit between stats.
    if (!main?.size) {
      main = main ? sameDatabase(path, main) : stat(path)
      checkFormat(main && main.isFile() && main.nlink === 1)
    }
    if (suffix === '-journal' && main.size === 0) {
      throw new PendingCreation(main)
    }
    checkFormat(main.size)
  }
}

// A concurrent first transaction can create its journal before writing the database header.
export async function openAfterCreation<T>(
  path: string,
  open: () => T,
  options?: { wal: boolean }
): Promise<T> {
  try {
    return open()
  } catch (error) {
    if (!(error instanceof PendingCreation)) {
      throw error
    }
    const { main } = error
    for (let ms = 1; ms <= 128; ms *= 2) {
      await delay(ms)
      const file = sameDatabase(path, main)
      if (file.size && !stat(`${path}-journal`)) {
        if (!options?.wal) {
          checkFormat(!stat(`${path}-wal`) && !stat(`${path}-shm`))
        }
        return open()
      }
    }
    throw error
  }
}

// Only formatting can vary in our historical declarations. Preserve quoted CHECK values.
function declaration(sql: string) {
  return sql.match(/'[^']*'|\w+|[^\s]/g)?.join(' ')
}

export function verifyCatalog(db: Database, schema: Record<string, string>, partial: boolean) {
  const pragma = (name: string) => db.pragma(name, { simple: true })
  const present = new Set<string>()
  for (const { name, sql, type, tbl_name } of db
    .prepare('SELECT name,sql,type,tbl_name FROM sqlite_schema')
    .iterate()) {
    if (type === 'index' && sql === null && String(name).startsWith('sqlite_autoindex_')) {
      continue
    }
    checkFormat(
      typeof name === 'string' &&
        Object.hasOwn(schema, name) &&
        !present.has(name) &&
        typeof sql === 'string' &&
        declaration(sql) === declaration(schema[name]) &&
        (type === 'table'
          ? tbl_name === name && sql.startsWith('CREATE TABLE ')
          : type === 'index' &&
            typeof tbl_name === 'string' &&
            schema[name].includes(` ON ${tbl_name}(`))
    )
    present.add(name)
  }
  checkFormat(partial || present.size === Object.keys(schema).length)
  checkFormat(present.size || (pragma('schema_version') === 0 && Number(pragma('page_count')) <= 1))
  checkFormat(pragma('integrity_check(1)') === 'ok')

  return present
}

export function initializeFormat(db: Database, format: Format) {
  const { application, schema, verify, version } = format
  const pragma = (name: string) => db.pragma(name, { simple: true })
  db.exec('PRAGMA busy_timeout=5000; PRAGMA trusted_schema=OFF; PRAGMA synchronous=FULL')
  db.exec(pragma('application_id') === application ? 'BEGIN' : 'BEGIN IMMEDIATE')
  try {
    const family = pragma('application_id')
    const current = pragma('user_version')
    const creating = family === 0 && current === 0
    const upgrading =
      format.maintenance &&
      format.maintenanceFrom !== undefined &&
      current === format.maintenanceFrom
    checkFormat(creating || (family === application && (current === version || upgrading)))
    const present = verifyCatalog(db, schema, creating)
    checkFormat(!creating || !present.size || format.maintenance)
    verify(db, present)
    if (creating) {
      for (const [name, sql] of Object.entries(schema)) {
        if (!present.has(name)) {
          db.exec(sql)
        }
      }
      db.exec(`PRAGMA application_id=${application}`)
      format.create?.(db)
    }
    if (creating || upgrading) {
      db.exec(`PRAGMA user_version=${version}`)
      checkFormat(pragma('application_id') === application && pragma('user_version') === version)
    }
    db.exec('COMMIT')
  } catch {
    if (db.isTransaction) {
      db.exec('ROLLBACK')
    }
    throw new Error('Unsupported or damaged database')
  }
}
