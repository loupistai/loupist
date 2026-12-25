import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, onTestFinished } from 'vitest'
import {
  ChartParams,
  type ChartCommand,
  type ChartLayout
} from '../../shared/rpc-contract/chart-params'
import { ChartStore } from './chart-store'

function chart() {
  const dir = mkdtempSync(join(tmpdir(), 'chart-edit-'))
  const path = join(dir, 'chart.sqlite')
  let store = new ChartStore(path)
  onTestFinished(() => {
    store.close()
    rmSync(dir, { recursive: true, force: true })
  })
  return {
    run(command: ChartCommand, actor: 'agent' | 'user' = 'user', objectId = 'LUMA') {
      const request = ChartParams.parse({ selector: 'id:test', objectId, command })
      return store.run('scope', request, actor).state!
    },
    restart() {
      store.close()
      store = new ChartStore(path)
    }
  }
}

it('keeps interleaved undo and redo scoped to their author and out of frozen evidence', () => {
  const { run, restart } = chart()
  const timestamp = Date.UTC(2026, 9, 8)
  const points = [{ timestamp, value: 111 }]
  const own = run({ action: 'draw', kind: 'level', points, text: 'Discarded' }).drawings[0]
  const other = run({ action: 'draw', kind: 'ray', points, text: 'Dismissed' }, 'agent').drawings[1]
  const edit = {
    action: 'draw-update',
    id: own.id,
    layoutRevision: 2,
    patch: { text: 'Saved', width: 3, points: [{ timestamp, value: 107 }] }
  } satisfies ChartCommand
  run(edit)
  expect(() => run(edit)).toThrow('Chart layout changed')
  run({ action: 'draw-dismiss', id: other.id, layoutRevision: 3 })
  run({ action: 'undo' }, 'agent')
  expect(run({ action: 'undo' }).drawings).toEqual([own])
  restart()
  expect(run({ action: 'redo' }, 'agent').drawings).toEqual([own, other])
  const saved = run({ action: 'redo' })
  expect(saved.drawings).toEqual([
    { ...own, text: 'Saved', width: 3, points: [{ timestamp, value: 107 }] }
  ])
  const pin = run({
    action: 'select',
    from: timestamp,
    to: timestamp,
    tf: '1D',
    revision: 0,
    layoutRevision: 8
  }).selection!
  run({ action: 'clear' })
  restart()
  expect(run({ action: 'undo' }).drawings).toEqual(saved.drawings)
  run({ action: 'draw-delete', id: own.id, layoutRevision: 10 })
  expect(run({ action: 'undo' }).drawings).toEqual(saved.drawings)
  const pinned = run({ action: 'read-selection', revision: pin.id }, 'agent').selection
  expect(pinned?.drawings).toEqual(saved.drawings)
  expect(JSON.stringify(pinned)).not.toMatch(/Discarded|Dismissed|drawingHistory/)
})

it('invalidates overlapping drawing history and keeps bulk deletion explicit', () => {
  const { run } = chart()
  const points = [{ timestamp: 0, value: 12 }]
  const { id } = run({ action: 'draw', kind: 'level', points, locked: true }).drawings[0]
  expect(() =>
    run({ action: 'draw-update', id, layoutRevision: 1, patch: { points } }, 'agent')
  ).toThrow('Drawing is locked')
  run({ action: 'draw-update', id, layoutRevision: 1, patch: { text: 'Review' } }, 'agent')
  expect(run({ action: 'undo' }).drawings[0]).toMatchObject({ author: 'user', text: 'Review' })
  expect(run({ action: 'clear' }, 'agent').drawings).toHaveLength(1)
  expect(run({ action: 'clear', scope: 'all', layoutRevision: 2 }, 'agent').drawings).toEqual([])
  expect(run({ action: 'undo' }, 'agent').drawings[0]).toMatchObject({
    author: 'user',
    text: 'Review'
  })
})

it('keeps pane placements attached to studies when reordered, reopened and copied across charts', () => {
  const { run, restart } = chart()
  const rsi = run({ action: 'study-add', type: 'RSI', layoutRevision: 0 }).studies[3]
  const layout = {
    scale: 'percentage',
    series: 'heikin',
    panes: [
      { id: 'study-legacy-VOL', height: 165, collapsed: true },
      { id: rsi.paneId, height: 210 }
    ],
    maximized: rsi.paneId,
    leftAxis: 'study-legacy-MACD'
  } satisfies ChartLayout
  run({ action: 'layout', layout, layoutRevision: 1 })
  run({ action: 'study-move', id: rsi.id, direction: 'up', layoutRevision: 2 })
  run({ action: 'timeframe', tf: '1W' })
  restart()
  expect(run({ action: 'read-selection' }).layout).toEqual({
    ...layout,
    panes: [
      { id: rsi.paneId, height: 210 },
      { id: 'study-legacy-VOL', height: 165, collapsed: true }
    ]
  })
  run({ action: 'template-save', name: 'Weekly', layoutRevision: 3 })
  restart()
  const copied = run(
    { action: 'template-apply', name: 'Weekly', layoutRevision: 0 },
    'user',
    'second'
  )
  const [, moved, axis, volume] = copied.studies
  expect(moved.id).not.toBe(rsi.id)
  expect(copied.studies.map((s) => s.origin.type)).toEqual(['MA_RIBBON', 'RSI', 'MACD', 'VOL'])
  expect(copied.layout).toEqual({
    scale: 'percentage',
    series: 'heikin',
    panes: [
      { id: moved.paneId, height: 210 },
      { id: volume.paneId, height: 165, collapsed: true }
    ],
    maximized: moved.paneId,
    leftAxis: axis.paneId
  })
})
