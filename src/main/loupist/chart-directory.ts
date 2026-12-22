import { randomUUID } from 'node:crypto'
import { requireThat } from './contract'
import {
  intervals,
  maxBars,
  type ChartBar,
  type ChartCommand
} from '../../shared/rpc-contract/chart-params'
import { LoupistDomainError } from '../../shared/loupist/domain-error'
import { isChartReplay, initialChart } from '../../shared/chart-sample'
import { normalizeLayout } from './chart-layout'
import type { ChartResult, ChartSummary, CitationSnapshot } from '../../shared/chart'
import type Database from '../sqlite/sync-database'
import type { StoredChart } from './chart-drawings'

type Chunks = { id: string; start: number; count: number }
type Histories = Record<string, Chunks>
type SavedChart = StoredChart & { selectionId?: string; histories?: Histories }
const histories = new WeakMap<StoredChart, Histories>()
const chunkSize = 256

// The profile rejects extra tables. Use its existing indexed (family, scope) key.
function chunkKey(id: string, index: number) {
  return `${id}:${String(index).padStart(16, '0')}`
}
function removeChunks(db: Database, chunks: Chunks, before = chunks.start + chunks.count) {
  db.prepare("DELETE FROM records WHERE family='chart_bars' AND scope BETWEEN ? AND ?").run(
    chunkKey(chunks.id, 0),
    chunkKey(chunks.id, Math.floor(before / chunkSize) - 1)
  )
}
function restoreChunks(db: Database, chunks: Chunks): ChartBar[] {
  const { id, start, count } = chunks
  requireThat(
    typeof id === 'string' &&
      /^[0-9a-f-]{36}$/.test(id) &&
      Number.isSafeInteger(start) &&
      start >= 0 &&
      Number.isSafeInteger(count) &&
      count > 0 &&
      count <= maxBars,
    'Invalid chart history'
  )
  const bars: ChartBar[] = []
  let index = Math.floor(start / chunkSize)
  for (const row of db
    .prepare(
      "SELECT scope, body FROM records WHERE family='chart_bars' AND scope BETWEEN ? AND ? ORDER BY scope"
    )
    .iterate(chunkKey(id, index), chunkKey(id, Math.floor((start + count - 1) / chunkSize)))) {
    requireThat(
      row.scope === chunkKey(id, index++) && row.body instanceof Uint8Array,
      'Missing chart history'
    )
    const part: ChartBar[] = JSON.parse(Buffer.from(row.body).toString())
    requireThat(Array.isArray(part) && part.length <= chunkSize, 'Invalid chart history')
    bars.push(...part)
  }
  requireThat(bars.length === count, 'Missing chart history')
  return bars
}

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
      `SELECT data FROM tails WHERE scope=?
       ${ids ? 'AND id IN (SELECT value FROM json_each(?))' : ''} ORDER BY id`
    )
    .iterate(scope, ...(ids ? [JSON.stringify(ids)] : []))
  const summaries: ChartSummary[] = []
  for (const row of rows) {
    const tail: Tail = JSON.parse(String(row.data))
    if (!tail.summary || !Number.isSafeInteger(tail.summary.barCount)) {
      throw new LoupistDomainError('Invalid chart summary')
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
    const { cursor, revision, feed, updatedAt } = next
    histories.set(next, histories.get(previous)!)
    const last = next.bars.at(-1)
    const tailRaw = JSON.stringify({ summary, cursor, revision, feed, updatedAt, last })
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
  citation: (revision: string) => CitationSnapshot,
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
    const shared = db.prepare(
      'SELECT 1 FROM charts WHERE id=? AND scope<>? AND instr(data,?)>0 LIMIT 1'
    )
    for (const [tf, history] of Object.entries(chunks)) {
      const resolution = intervals.find((value) => value === tf)
      const target = tf === stored.resolution ? stored : resolution && stored.series?.[resolution]
      requireThat(target, 'Unknown chart resolution')
      target.bars = restoreChunks(db, history)
      if (shared.get(id, scope, history.id)) {
        delete chunks[tf]
      }
    }
    histories.set(stored, chunks)
  }

  if (isChartReplay(stored)) {
    stored.sample = true
  }
  if (selectionId) {
    stored.selection = citation(selectionId)
  }
  if (tailRaw !== undefined && !isNew) {
    restoreTail(stored, JSON.parse(tailRaw))
  }
  return { stored, isNew }
}
