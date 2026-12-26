import { lazyZodSchema } from '../../shared/schema/lazy-zod-schema'
import { readJson } from './persisted-json'
import { chartSchemas } from './chart-codec'
import { maxBars, type ChartBar } from '../../shared/rpc-contract/chart-params'
import type Database from '../sqlite/sync-database'
import { requireThat } from './contract'

export type Chunks = { id: string; start: number; count: number }
export type Histories = Record<string, Chunks>
export const chunkSize = 256
const chunk = lazyZodSchema(() => chartSchemas().chartBars.min(1).max(chunkSize))

// The profile rejects extra tables. Use its existing indexed (family, scope) key.
export function chunkKey(id: string, index: number) {
  return `${id}:${String(index).padStart(16, '0')}`
}

export function removeChunks(db: Database, chunks: Chunks, before = chunks.start + chunks.count) {
  db.prepare("DELETE FROM records WHERE family='chart_bars' AND scope BETWEEN ? AND ?").run(
    chunkKey(chunks.id, 0),
    chunkKey(chunks.id, Math.floor(before / chunkSize) - 1)
  )
}

export function restoreChunks(db: Database, chunks: Chunks): ChartBar[] {
  const { id, start, count } = chunks
  requireThat(
    typeof id === 'string' &&
      /^[0-9a-f-]{36}$/.test(id) &&
      Number.isSafeInteger(start) &&
      start >= 0 &&
      Number.isSafeInteger(count) &&
      count > 0 &&
      count <= maxBars &&
      Number.isSafeInteger(start + count),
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
    const part = readJson(chunk, row.body, 'Invalid chart history')
    const offset = start + bars.length
    requireThat(
      part.length === Math.min(chunkSize - (offset % chunkSize), count - bars.length) &&
        (bars.at(-1)?.timestamp ?? -1) < part[0].timestamp,
      'Invalid chart history'
    )
    bars.push(...part)
  }
  requireThat(bars.length === count, 'Missing chart history')
  return bars
}
