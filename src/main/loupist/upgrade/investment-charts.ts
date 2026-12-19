import { createHash } from 'node:crypto'
import Database from '../../sqlite/sync-database'
import type { ChartTemplate, CitationSnapshot } from '../../../shared/chart'
import { normalizeStudies } from '../../../shared/chart-compute'
import { legacySampleSource, sampleSource } from '../../../shared/chart-sample'
import { checkDatabasePath, checkFormat, verifyCatalog } from '../sqlite-format'
import { chartAndRecordTables, citationViews } from '../storage/table-schema'
import { normalizeLayout, paneLayout } from '../chart-layout'
import { restoreTail } from '../chart-directory'
import { chartSummary } from '../chart-summary'
import { view } from '../chart-commands'
import type { StoredChart } from '../chart-drawings'

export function importCharts(db: Database, path: string) {
  checkDatabasePath(path)
  const source = new Database(path, { readonly: true, fileMustExist: true })
  try {
    source.exec('PRAGMA trusted_schema=OFF; BEGIN')
    checkFormat(
      source.pragma('application_id', { simple: true }) === 0 &&
        source.pragma('user_version', { simple: true }) === 0
    )
    const tables = verifyCatalog(
      source,
      { ...chartAndRecordTables, citation_views: citationViews },
      true
    )
    const proof = db.prepare("SELECT digest FROM imports WHERE family='charts' AND scope='*'").get()
    if (!proof) {
      checkFormat(
        !db
          .prepare(
            'SELECT 1 FROM charts UNION ALL SELECT 1 FROM tails UNION ALL SELECT 1 FROM citations LIMIT 1'
          )
          .get()
      )
    }
    const hash = createHash('sha256')
    for (const table of ['charts', 'tails', 'citations']) {
      checkFormat(tables.has(table))
      const insert = db.prepare(
        `INSERT INTO ${table} VALUES(${table === 'citations' ? '?,?,?,?' : '?,?,?'})`
      )
      for (const row of source.prepare(`SELECT * FROM ${table}`).iterate()) {
        hash.update(JSON.stringify(row))
        if (!proof) {
          const { scope, id, data, revision } = row
          if (table === 'citations') {
            insert.run(scope, id, revision, data)
          } else {
            insert.run(scope, id, data)
          }
        }
      }
    }
    // V1 proofs covered only chart rows. The target already owns any subsequent record edits.
    if (proof && proof.digest === hash.copy().digest('hex')) {
      return
    }
    hash.update('records')
    if (tables.has('records')) {
      for (const { family, scope, version, body } of source
        .prepare('SELECT * FROM records ORDER BY family,scope')
        .iterate()) {
        checkFormat(family === 'chart_templates' || family === 'chart_scripts')
        checkFormat(body instanceof Uint8Array)
        hash.update(JSON.stringify([family, scope, version, body.byteLength])).update(body)
        if (proof) {
          continue
        }
        const prior = db
          .prepare('SELECT version,body FROM records WHERE family=? AND scope=?')
          .get(family, scope)
        if (prior) {
          checkFormat(
            prior.version === version &&
              prior.body instanceof Uint8Array &&
              Buffer.from(prior.body).equals(body)
          )
        } else {
          db.prepare('INSERT INTO records VALUES(?,?,?,?)').run(family, scope, version, body)
          db.prepare('INSERT INTO changes(family,scope,version) VALUES(?,?,?)').run(
            family,
            scope,
            version
          )
        }
      }
    }
    const digest = hash.digest('hex')
    if (proof) {
      checkFormat(proof.digest === digest)
    } else {
      db.prepare("INSERT INTO imports VALUES('charts','*',?)").run(digest)
    }
  } finally {
    source.close()
  }
}

export function convertTemplates(bytes: Buffer) {
  const templates: ChartTemplate[] = JSON.parse(
    new TextDecoder('utf-8', { fatal: true }).decode(bytes)
  )
  checkFormat(Array.isArray(templates) && templates.length <= 32)
  for (const template of templates) {
    checkFormat(
      typeof template.name === 'string' &&
        template.name.length <= 64 &&
        (template.author === 'user' || template.author === 'agent')
    )
    template.studies = normalizeStudies(template.studies)
    if (template.layout) {
      paneLayout(template.layout, template.studies)
    }
  }
  return Buffer.from(JSON.stringify(templates))
}

function convertLayout<T extends StoredChart>(record: T, id: string) {
  checkFormat(record.objectRef.id === id && Array.isArray(record.bars))
  record.layoutRevision ??= 0
  record.mode ??= record.feed ? 'live' : 'fixed'
  checkFormat(
    Number.isSafeInteger(record.cursor) &&
      Number.isSafeInteger(record.revision) &&
      Number.isSafeInteger(record.layoutRevision) &&
      ['live', 'batch', 'fixed'].includes(record.mode)
  )
  if (record.sample && record.source === legacySampleSource) {
    record.source = sampleSource
  }
  record.studies = normalizeStudies(record.studies)
  return normalizeLayout(record)
}

export function convertCharts(db: Database) {
  checkFormat(
    !db
      .prepare('SELECT 1 FROM tails LEFT JOIN charts USING(scope,id) WHERE charts.id IS NULL')
      .get()
  )
  const select = db.prepare('SELECT data FROM citations WHERE scope=? AND id=? AND revision=?')
  const tail = db.prepare('SELECT data FROM tails WHERE scope=? AND id=?')
  for (const { scope, id, data } of db.prepare('SELECT scope,id,data FROM charts').iterate()) {
    checkFormat(typeof scope === 'string' && typeof id === 'string' && typeof data === 'string')
    const raw: StoredChart & { deleted?: true; selectionId?: string } = JSON.parse(data)
    const patch = tail.get(scope, id)
    if (raw.deleted) {
      checkFormat(!patch && Number.isSafeInteger(raw.cursor) && Number.isSafeInteger(raw.revision))
      if (raw.layoutRevision === undefined) {
        raw.layoutRevision = 0
        db.prepare('UPDATE charts SET data=? WHERE scope=? AND id=?').run(
          JSON.stringify(raw),
          scope,
          id
        )
      } else {
        checkFormat(Number.isSafeInteger(raw.layoutRevision) && raw.layoutRevision >= 0)
      }
      continue
    }
    if (patch) {
      checkFormat(typeof patch.data === 'string')
      const value = JSON.parse(patch.data)
      if (Object.hasOwn(value, 'last')) {
        checkFormat(
          Number.isSafeInteger(value.cursor) &&
            value.cursor >= raw.cursor &&
            Number.isSafeInteger(value.revision) &&
            value.revision >= raw.revision &&
            raw.bars.length &&
            Number.isFinite(value.last?.close) &&
            value.last.timestamp === raw.bars.at(-1)?.timestamp
        )
        restoreTail(raw, value)
      } else {
        checkFormat(value.summary && Object.keys(value).length === 1)
      }
    }
    const record = convertLayout(raw, id)
    if (record.selection) {
      const snapshot = record.selection
      checkFormat(
        typeof snapshot.id === 'string' &&
          (!record.selectionId || record.selectionId === snapshot.id)
      )
      const prior = select.get(scope, id, snapshot.id)
      const encoded = JSON.stringify(snapshot)
      if (prior) {
        checkFormat(prior.data === encoded)
      } else {
        db.prepare('INSERT INTO citations VALUES(?,?,?,?)').run(scope, id, snapshot.id, encoded)
      }
      record.selectionId = snapshot.id
      delete record.selection
    }
    if (record.selectionId) {
      checkFormat(select.get(scope, id, record.selectionId))
    }
    const serialized = JSON.stringify(record)
    if (serialized !== data) {
      db.prepare('UPDATE charts SET data=? WHERE scope=? AND id=?').run(serialized, scope, id)
    }
    const summary = JSON.stringify({
      summary: chartSummary(view(record, record.tf), record.selectionId)
    })
    if (summary !== patch?.data) {
      db.prepare('INSERT OR REPLACE INTO tails VALUES(?,?,?)').run(scope, id, summary)
    }
  }
  for (const { scope, id, revision, data } of db
    .prepare('SELECT scope,id,revision,data FROM citations')
    .iterate()) {
    checkFormat(
      typeof data === 'string' &&
        typeof id === 'string' &&
        typeof scope === 'string' &&
        typeof revision === 'string'
    )
    const snapshot: CitationSnapshot = JSON.parse(data)
    checkFormat(snapshot.id === revision)
    const next = JSON.stringify(convertLayout(snapshot, id))
    if (next !== data) {
      db.prepare('INSERT INTO citation_views VALUES(?,?,?,?)').run(scope, id, revision, next)
    }
  }
}
