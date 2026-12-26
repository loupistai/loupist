import { randomUUID } from 'node:crypto'
import { requireThat } from './contract'
import {
  chunkKey,
  chunkSize,
  removeChunks,
  restoreChunks,
  type Histories
} from './chart-history-chunks'
import { intervals, type ChartBar, type ChartCommand } from '../../shared/rpc-contract/chart-params'
import { LoupistDomainError } from '../../shared/loupist/domain-error'
import { isChartReplay, initialChart } from '../../shared/chart-sample'
import { normalizeLayout } from './chart-layout'
import type { ChartResult, ChartSummary, CitationSnapshot } from '../../shared/chart'
import { upgradeLegacyTail } from './chart-legacy-summary'
import type Database from '../sqlite/sync-database'
import type { StoredChart } from './chart-drawings'

type SavedChart = StoredChart & { selectionId?: string; histories?: Histories }
const histories = new WeakMap<StoredChart, Histories>()

function persistHistories(
  db: Database,
  previous: StoredChart,
  next: StoredChart,
  command: ChartCommand
) {
  const old = histories.get(previous) ?? {}
  const saved: Histories = {}
  const write = db.prepare("INSERT OR REPLACE INTO records VALUES ('chart_bars',?,1,?)")
  function persist(tf: string, bars: ChartBar[], prior?: ChartBar[]) {
    if (!bars.length) {
      return
    }
    const existing = old[tf]
    if (existing && prior === bars && tf !== previous.resolution) {
      saved[tf] = existing
      return
    }
    let start = 0
    let first = 0
    const dirty = new Set<number>()
    const append = existing && prior && (command.action === 'stream' || prior === bars)
    if (append) {
      let drop = 0
      while (drop < prior.length && prior[drop].timestamp < bars[0].timestamp) {
        drop++
      }
      start = existing.start + drop
      first = Math.max(0, prior.length - drop - 1)
      if (drop) {
        if (Math.floor(start / chunkSize) > Math.floor(existing.start / chunkSize)) {
          removeChunks(db, existing, start)
        }
        dirty.add(Math.floor(start / chunkSize))
      }
      for (const frame of command.action === 'stream' ? command.frames : []) {
        if (frame.type !== 'correct') {
          continue
        }
        const index = bars.findIndex((b) => b.timestamp === frame.bar.timestamp)
        if (index !== -1) {
          dirty.add(Math.floor((start + index) / chunkSize))
        }
      }
    }
    const id = append ? existing.id : randomUUID()
    saved[tf] = { id, start, count: bars.length }
    for (
      let i = Math.floor((start + first) / chunkSize);
      i * chunkSize < start + bars.length;
      i++
    ) {
      dirty.add(i)
    }
    for (const i of dirty) {
      const at = i * chunkSize - start
      write.run(
        chunkKey(id, i),
        Buffer.from(JSON.stringify(bars.slice(Math.max(at, 0), at + chunkSize)))
      )
    }
  }
  const before = (tf: StoredChart['resolution']) =>
    tf === previous.resolution ? previous.bars : previous.series?.[tf]?.bars
  persist(next.resolution, next.bars, before(next.resolution))
  const series = { ...next.series }
  for (const tf of intervals) {
    const entry = series[tf]
    if (entry) {
      persist(tf, entry.bars, before(tf))
      series[tf] = { ...entry, bars: [] }
    }
  }
  for (const [tf, chunks] of Object.entries(old)) {
    if (saved[tf]?.id !== chunks.id) {
      removeChunks(db, chunks, Math.ceil((chunks.start + chunks.count) / chunkSize) * chunkSize)
    }
  }
  histories.set(next, saved)
  return { histories: saved, bars: [], series }
}
type DeletedChart = Pick<StoredChart, 'cursor' | 'layoutRevision' | 'revision'> & { deleted: true }
type Tail = { summary?: ChartSummary; last?: StoredChart['bars'][number] } & Partial<
  Pick<StoredChart, 'cursor' | 'revision' | 'feed' | 'updatedAt' | 'quoteRef'>
>

export function restoreTail(stored: StoredChart, patch?: Tail) {
  if (!patch?.last || patch.cursor === undefined || patch.revision === undefined) {
    return
  }
  stored.bars[stored.bars.length - 1] = patch.last
  Object.assign(stored, {
    revision: patch.revision,
    cursor: patch.cursor,
    feed: patch.feed,
    updatedAt: patch.updatedAt,
    ...(Object.hasOwn(patch, 'quoteRef') ? { quoteRef: patch.quoteRef } : {})
  })
}

export function listCharts(db: Database, scope: string, includeDeleted = false): ChartResult {
  const summaries = chartSummaries(db, scope)
  const result: ChartResult = { objects: summaries.map((s) => s.id), summaries }
  if (includeDeleted) {
    result.tombstones = []
    for (const row of db
      .prepare(
        'SELECT c.id,c.data FROM charts c LEFT JOIN tails t USING(scope,id) WHERE c.scope=? AND t.id IS NULL'
      )
      .iterate(scope)) {
      const record: SavedChart | DeletedChart = JSON.parse(String(row.data))
      if ('deleted' in record) {
        result.tombstones.push({ id: String(row.id), cursor: record.cursor })
      }
    }
  }
  return result
}

export function chartSummaries(db: Database, scope: string, ids?: string[]): ChartSummary[] {
  const rows = db
    .prepare(
      `SELECT id,data FROM tails WHERE scope=? ${ids ? 'AND id IN (SELECT value FROM json_each(?))' : ''} ORDER BY id`
    )
    .all(scope, ...(ids ? [JSON.stringify(ids)] : []))
  const summaries: ChartSummary[] = []
  for (const row of rows) {
    const id = String(row.id)
    const tailRaw = String(row.data)
    const tail: Tail = JSON.parse(tailRaw)
    if (!tail.summary || !Number.isSafeInteger(tail.summary.barCount)) {
      throw new LoupistDomainError('Invalid chart summary')
    }
    if (tail.summary.barCount > 0 && tail.summary.observedMs === undefined) {
      const { stored, isNew } = readChart(db, scope, id, undefined, {
        ...chartRows(db, scope, id),
        tailRaw
      })
      if (!isNew) {
        const upgraded = upgradeLegacyTail(stored, tail)
        try {
          db.prepare('UPDATE tails SET data=? WHERE scope=? AND id=?').run(
            JSON.stringify(upgraded.tail),
            scope,
            id
          )
        } catch {
          /* read-only db */
        }
        summaries.push(upgraded.summary)
        continue
      }
    }
    summaries.push(tail.summary)
  }
  return summaries
}

export function deleteChart(db: Database, scope: string, state: StoredChart) {
  const { id } = state.objectRef
  for (const chunks of Object.values(histories.get(state) ?? {})) {
    removeChunks(db, chunks, Math.ceil((chunks.start + chunks.count) / chunkSize) * chunkSize)
  }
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
  previous: StoredChart,
  command: ChartCommand,
  previousRaw: string | undefined
) {
  const { id } = next.objectRef
  if (
    command.action === 'stream' &&
    histories.get(previous)?.[previous.resolution] &&
    previous.mode === next.mode &&
    previous.resolution === next.resolution &&
    previous.bars.at(-1)?.timestamp === next.bars.at(-1)?.timestamp &&
    next.bars.length &&
    !command.frames.some((f) => f.type === 'correct')
  ) {
    histories.set(next, histories.get(previous)!)
    const tailRaw = JSON.stringify({
      summary,
      cursor: next.cursor,
      revision: next.revision,
      feed: next.feed,
      updatedAt: next.updatedAt,
      quoteRef: next.quoteRef,
      last: next.bars.at(-1)
    })
    db.prepare('INSERT OR REPLACE INTO tails VALUES (?,?,?)').run(scope, id, tailRaw)
    return { chartRaw: previousRaw, tailRaw }
  }
  // Keep single-chunk histories readable by legacy chart importers.
  const inline =
    !histories.has(previous) &&
    next.bars.length <= chunkSize &&
    !Object.keys(next.series ?? {}).length
  const metadata = inline ? {} : persistHistories(db, previous, next, command)
  const tailRaw = JSON.stringify({ summary })
  const { selection, ...chart } = next
  const chartRaw = JSON.stringify({ ...chart, ...metadata, selectionId: selection?.id })
  db.prepare('INSERT OR REPLACE INTO tails VALUES (?,?,?)').run(scope, id, tailRaw)
  db.prepare('INSERT OR REPLACE INTO charts VALUES (?,?,?)').run(scope, id, chartRaw)
  return { chartRaw, tailRaw }
}

export function chartRows(db: Database, scope: string, id: string) {
  const chart = db.prepare('SELECT data FROM charts WHERE scope=? AND id=?').get(scope, id)
  const tail = db.prepare('SELECT data FROM tails WHERE scope=? AND id=?').get(scope, id)
  return { chartRaw: chart && String(chart.data), tailRaw: tail && String(tail.data) }
}

export function readChart(
  db: Database,
  scope: string,
  id: string,
  citation: ((revision: string) => CitationSnapshot) | undefined,
  { chartRaw, tailRaw }: ReturnType<typeof chartRows>
) {
  const record: SavedChart | DeletedChart | undefined =
    chartRaw === undefined ? undefined : JSON.parse(chartRaw)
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
  const { selectionId, histories: chunks, ...stored } = normalizeLayout(raw)
  if (chunks) {
    // Profile merges can copy a manifest. Shared chunks detach on the first write.
    const peers = db.prepare('SELECT scope FROM charts WHERE id=? AND scope<>?').all(id, scope)
    const shared = db.prepare('SELECT 1 FROM charts WHERE scope=? AND id=? AND instr(data,?)>0')
    for (const [tf, history] of Object.entries(chunks)) {
      const resolution = intervals.find((value) => value === tf)
      const target = tf === stored.resolution ? stored : resolution && stored.series?.[resolution]
      requireThat(target, 'Unknown chart resolution')
      target.bars = restoreChunks(db, history)
      if (peers.some((peer) => shared.get(peer.scope, id, history.id))) {
        delete chunks[tf]
      }
    }
    histories.set(stored, chunks)
  }

  if (isChartReplay(stored)) {
    stored.sample = true
  }
  if (selectionId && citation) {
    stored.selection = citation(selectionId)
  }
  if (tailRaw !== undefined && !isNew) {
    restoreTail(stored, JSON.parse(tailRaw))
  }
  return { stored, isNew }
}
