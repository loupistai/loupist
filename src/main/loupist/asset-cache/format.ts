import formats from '../../../shared/loupist/upgrade/formats.json'
import type Database from '../../sqlite/sync-database'
import type { SqliteRow } from '../../sqlite/sqlite-statement'
import { checkFormat, initializeFormat } from '../sqlite-format'
import { freshMs, missMs, revision } from './revision'
import { normalizeAssetQuery } from './openfigi'
import type { Stored } from './store'

const schema = {
  observations: `CREATE TABLE observations (
    scope TEXT NOT NULL, revision INTEGER NOT NULL, query TEXT NOT NULL, kind TEXT NOT NULL,
    at INTEGER NOT NULL, until INTEGER NOT NULL, raw TEXT, PRIMARY KEY(scope,revision)
  ) STRICT`,
  evicted_heads: `CREATE TABLE evicted_heads (
    scope TEXT NOT NULL, digest BLOB NOT NULL, revision INTEGER NOT NULL, at INTEGER NOT NULL,
    PRIMARY KEY(scope,digest)
  ) STRICT, WITHOUT ROWID`,
  lookup: 'CREATE INDEX lookup ON observations(scope,query,revision DESC)',
  misses: "CREATE INDEX misses ON observations(scope,revision DESC) WHERE kind='miss'"
}

function timestamp(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value)
}

export function decode({ revision, kind, at, until, raw }: SqliteRow): Stored {
  checkFormat(timestamp(revision) && revision > 0 && timestamp(at) && timestamp(until))
  if (kind === 'invalidated') {
    checkFormat(raw === null && at === until)
  } else {
    checkFormat(typeof raw === 'string' && (kind === 'candidates' || kind === 'miss'))
    checkFormat(kind === 'miss' ? until === at + missMs : until >= at && until <= at + freshMs)
  }
  return { revision, kind, at, until, raw }
}

function verify(db: Database, present: ReadonlySet<string>) {
  if (!present.size) {
    return
  }
  // R1 had both indexes before R2 added eviction fences. Either initializer could stop early.
  checkFormat(present.has('observations') && (!present.has('misses') || present.has('lookup')))
  const rows = db.prepare('SELECT scope,revision,query,kind,at,until,raw FROM observations')
  for (const row of rows.iterate()) {
    const { scope, query } = row
    checkFormat(
      typeof scope === 'string' &&
        scope.trim() &&
        scope.length <= 256 &&
        scope.isWellFormed() &&
        !/\p{Cc}/u.test(scope) &&
        typeof query === 'string'
    )
    const parsed = normalizeAssetQuery(JSON.parse(query))
    checkFormat(JSON.stringify(parsed) === query)
    revision(parsed, decode(row))
  }
  const excess = db.prepare(
    "SELECT 1 FROM observations WHERE kind='miss' GROUP BY scope HAVING count(*)>2048 LIMIT 1"
  )
  checkFormat(!excess.get())
  if (present.has('evicted_heads')) {
    const invalid = db.prepare(`SELECT 1 FROM evicted_heads e
      WHERE length(digest) != 32 OR revision < 1 OR at NOT BETWEEN -9007199254740991 AND 9007199254740991
      OR NOT EXISTS (SELECT 1 FROM observations WHERE scope=e.scope AND revision>e.revision)
      OR EXISTS (SELECT 1 FROM observations WHERE scope=e.scope AND revision=e.revision)
      LIMIT 1`)
    checkFormat(!invalid.get())
  }
}

export function initializeCache(db: Database, maintenance = false) {
  initializeFormat(db, {
    version: formats.assetCache,
    maintenance,
    maintenanceFrom: 1,
    application: 0x41494546, // Stable cache application ID
    schema,
    verify
  })
}
