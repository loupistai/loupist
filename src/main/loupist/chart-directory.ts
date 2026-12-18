import { isChartReplay, initialChart } from '../../shared/chart-sample'
import { canEdit, normalizeLayout, type Actor } from './chart-layout'
import { requireThat } from './contract'
import type { ChartResult, ChartSummary, CitationSnapshot } from '../../shared/chart'
import type Database from '../sqlite/sync-database'
import type { StoredChart } from './chart-drawings'

type SavedChart = StoredChart & { selectionId?: string }
type DeletedChart = {
  deleted: true
  cursor: number
  layoutRevision: number
  revision: number
}
type Tail = { summary?: ChartSummary; last?: StoredChart['bars'][number] } & Partial<
  Pick<StoredChart, 'cursor' | 'revision' | 'feed' | 'updatedAt'>
>

export function restoreTail(stored: StoredChart, patch?: Tail) {
  if (patch?.last && patch.cursor !== undefined && patch.revision !== undefined) {
    stored.bars[stored.bars.length - 1] = patch.last
    stored.revision = patch.revision
    stored.cursor = patch.cursor
    stored.feed = patch.feed
    stored.updatedAt = patch.updatedAt
  }
}

export function listCharts(
  db: Database,
  scope: string,
  legacyScope?: string,
  recoverLegacy?: boolean,
  check?: () => void
): ChartResult {
  let legacyAvailable: boolean | undefined
  if (legacyScope && scope !== legacyScope) {
    const available = db.prepare(
      'SELECT id FROM charts WHERE scope=? EXCEPT SELECT id FROM charts WHERE scope=?'
    )
    if (recoverLegacy) {
      db.exec('BEGIN IMMEDIATE')
      try {
        for (const table of ['tails', 'citations', 'charts']) {
          db.prepare(
            `UPDATE ${table} SET scope=? WHERE scope=? AND id IN (SELECT id FROM charts WHERE scope=? EXCEPT SELECT id FROM charts WHERE scope=?)`
          ).run(scope, legacyScope, legacyScope, scope)
        }
        check?.()
        db.exec('COMMIT')
      } finally {
        if (db.isTransaction) {
          db.exec('ROLLBACK')
        }
      }
    }
    legacyAvailable = !!available.get(legacyScope, scope)
  }
  const summaries = chartSummaries(db, scope)
  return { objects: summaries.map((s) => s.id), summaries, legacyAvailable }
}

export function chartSummaries(db: Database, scope: string, ids?: string[]): ChartSummary[] {
  const rows = db
    .prepare(
      `SELECT data FROM tails WHERE scope=?
       ${ids ? 'AND id IN (SELECT value FROM json_each(?))' : ''} ORDER BY id`
    )
    .iterate(scope, ...(ids ? [JSON.stringify(ids)] : []))
  const summaries: ChartSummary[] = []
  for (const row of rows) {
    const tail: Tail = JSON.parse(String(row.data))
    if (!tail.summary || !Number.isSafeInteger(tail.summary.barCount)) {
      throw new Error('Invalid chart summary')
    }
    summaries.push(tail.summary)
  }
  return summaries
}

export function deleteChart(db: Database, scope: string, state: StoredChart, author: Actor) {
  requireThat(
    author === 'user' ||
      (!state.signalLinks?.length &&
        state.drawings.every((d) => d.author === 'agent') &&
        state.studies.every((s) => canEdit(s, author))),
    'This chart contains user edits. Delete it from Charts in Loupist.'
  )
  const { id } = state.objectRef
  const cursor = state.cursor + 1
  // Keep only version fences so stale edits cannot apply to a recreated ID.
  const deleted: DeletedChart = {
    deleted: true,
    cursor,
    layoutRevision: state.layoutRevision + 1,
    revision: state.revision + 1
  }
  db.prepare('UPDATE charts SET data=? WHERE scope=? AND id=?').run(
    JSON.stringify(deleted),
    scope,
    id
  )
  db.prepare('DELETE FROM tails WHERE scope=? AND id=?').run(scope, id)
  return { id, cursor }
}

export function saveChart(
  db: Database,
  scope: string,
  next: StoredChart,
  summary: ChartSummary,
  patchLast: boolean
) {
  const {
    objectRef: { id },
    cursor,
    revision,
    feed,
    updatedAt
  } = next
  const last = next.bars.at(-1)
  // Keep list reads independent of history size and avoid rewriting bars on each tick.
  const tail =
    patchLast && last ? { summary, cursor, revision, feed, last, updatedAt } : { summary }
  db.prepare('INSERT OR REPLACE INTO tails VALUES (?,?,?)').run(scope, id, JSON.stringify(tail))
  if (!patchLast || !last) {
    db.prepare('INSERT OR REPLACE INTO charts VALUES (?,?,?)').run(
      scope,
      id,
      JSON.stringify({ ...next, selection: undefined, selectionId: next.selection?.id })
    )
  }
}

export function readChart(
  db: Database,
  scope: string,
  id: string,
  citation: (revision: string) => CitationSnapshot
) {
  const row = db.prepare('SELECT data FROM charts WHERE scope=? AND id=?').get(scope, id)
  const record: SavedChart | DeletedChart | undefined = row && JSON.parse(String(row.data))
  const isNew = !record || 'deleted' in record
  const initial = (): SavedChart => ({ ...initialChart(id), mode: 'fixed', acceptFirstFeed: true })
  const raw: SavedChart =
    record && 'deleted' in record
      ? {
          ...initial(),
          cursor: record.cursor,
          layoutRevision: record.layoutRevision,
          revision: record.revision
        }
      : (record ?? initial())
  const { selectionId, ...stored } = normalizeLayout(raw)

  if (isChartReplay(stored)) {
    stored.sample = true
  }
  if (selectionId) {
    stored.selection = citation(selectionId)
  }
  const tail = db.prepare('SELECT data FROM tails WHERE scope=? AND id=?').get(scope, id)
  if (tail && !isNew) {
    restoreTail(stored, JSON.parse(String(tail.data)))
  }
  return { stored, isNew }
}
