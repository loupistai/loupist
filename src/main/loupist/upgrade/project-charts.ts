import type Database from '../../sqlite/sync-database'
import { readTemplates } from '../chart-layout'
import { readScripts, scriptHash } from '../chart-script-store'
import { key } from '../contract'
import type { Locations } from '../project-data'
import { save } from './investment'

function mergeLibrary(db: Database, target: string, source: string) {
  const scripts = readScripts(db, target)
  const other = readScripts(db, source)
  for (const { slug } of other.list()) {
    if (scripts.find(slug)) {
      continue
    }
    const existing = readScripts(db, target)
    const items = existing.list().map((s) => existing.get(s.slug))
    const item = other.get(slug)
    if (
      items.length < 64 &&
      Buffer.byteLength(JSON.stringify([...items, item])) <= 4 * 1024 * 1024
    ) {
      existing.write(slug, undefined, item)
    }
  }
  const history = scripts.history().map((v) => scripts.archived(v.slug, v.versionHash))
  const before = history.length
  for (const { slug, versionHash } of other.history()) {
    if (
      history.length < 64 &&
      !history.some((v) => v.slug === slug && v.versionHash === versionHash)
    ) {
      history.push(other.archived(slug, versionHash))
    }
  }
  if (history.length > before) {
    const scope = key('chart-script-history', target)
    const row = db
      .prepare("SELECT version FROM records WHERE family='chart_scripts' AND scope=?")
      .get(scope)
    save(
      db,
      'chart_scripts',
      scope,
      Number(row?.version ?? 0) + 1,
      Buffer.from(JSON.stringify({ version: 1, entries: history }))
    )
  }
  const { templates, templateVersion } = readTemplates(db, target)
  const initial = templates.length
  for (const template of readTemplates(db, source).templates) {
    if (templates.length < 32 && !templates.some((t) => t.name === template.name)) {
      templates.push(template)
    }
  }
  if (templates.length > initial) {
    save(db, 'chart_templates', target, templateVersion + 1, Buffer.from(JSON.stringify(templates)))
  }
}

function mergeCharts(db: Database, target: string, source: string) {
  for (const table of ['tails', 'citations', 'citation_views', 'charts']) {
    const columns = table === 'tails' || table === 'charts' ? 'id,data' : 'id,revision,data'
    db.prepare(`INSERT INTO ${table} SELECT ?,${columns} FROM ${table}
      WHERE scope=? AND id IN (SELECT id FROM charts WHERE scope=? EXCEPT SELECT id FROM charts WHERE scope=?)`).run(
      target,
      source,
      source,
      target
    )
  }
  mergeLibrary(db, target, source)
  // A pinned version can outlive both the script and its editable history.
  const copy = db.prepare("INSERT OR IGNORE INTO records VALUES ('chart_scripts',?,1,?)")
  for (const row of db
    .prepare("SELECT scope,body FROM records WHERE family='chart_scripts'")
    .iterate()) {
    if (row.body instanceof Uint8Array) {
      const hash = scriptHash(Buffer.from(row.body).toString())
      if (key('chart-script-version', source, hash) === row.scope) {
        copy.run(key('chart-script-version', target, hash), row.body)
      }
    }
  }
}

export function attachCharts(
  db: Database,
  address: string,
  sources: { chart: string }[]
): Locations {
  const present = db.prepare('SELECT 1 FROM charts WHERE scope=? LIMIT 1')
  const scripts = db.prepare(
    "SELECT 1 FROM records WHERE (family='chart_scripts' AND scope IN (?,?)) OR (family='chart_templates' AND scope=?) LIMIT 1"
  )
  const populated = sources.filter(
    ({ chart }) =>
      present.get(chart) || scripts.get(chart, key('chart-script-history', chart), chart)
  )
  const chart = populated.length > 1 ? key('local.chart', address) : populated[0]?.chart
  if (chart && populated.length > 1) {
    for (const source of populated) {
      mergeCharts(db, chart, source.chart)
    }
  }
  return { chart }
}

export function restoreCharts(
  db: Database,
  target: string,
  source: string,
  approve: () => boolean
) {
  if (
    target === source ||
    !db
      .prepare('SELECT id FROM charts WHERE scope=? EXCEPT SELECT id FROM charts WHERE scope=?')
      .get(source, target) ||
    !approve()
  ) {
    return
  }
  for (const table of ['tails', 'citations', 'charts']) {
    db.prepare(
      `UPDATE ${table} SET scope=? WHERE scope=? AND id IN (SELECT id FROM charts WHERE scope=? EXCEPT SELECT id FROM charts WHERE scope=?)`
    ).run(target, source, source, target)
  }
}
