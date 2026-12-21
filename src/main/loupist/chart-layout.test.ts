import { upgradeInvestment } from './upgrade/investment'
import { createInvestmentV1 } from './upgrade/investment.test-fixture'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { applyChartTail } from '../../shared/chart'
import { ChartParams, type ChartCommand } from '../../shared/rpc-contract/chart-params'
import { ChartStore } from './chart-store'

const target = { selector: 'id:work', objectId: 'sample' }

it('migrates the legacy layout without rewriting immutable citations or losing the live tail', () => {
  const directory = mkdtempSync(join(tmpdir(), 'chart-layout-'))
  const path = join(directory, 'chart.sqlite')
  const revision = '32d17e32-5062-43da-9d67-aa776c180a48'
  const snapshot = {
    objectRef: { kind: 'chart', id: target.objectId },
    source: 'sample',
    tf: '1D',
    resolution: '1D',
    cursor: 3,
    revision: 1,
    studies: ['EMA', 'VOL', 'MA', 'BOLL', 'MACD', 'KDJ', 'RSI'],
    bars: [{ timestamp: 0, close: 3 }],
    events: [],
    drawings: []
  }
  const evidence = JSON.stringify({ ...snapshot, id: revision, from: 0, to: 0 })
  const db = createInvestmentV1(path)
  const store = new ChartStore(db)
  const run = (command: ChartCommand) => store.run('a', { ...target, command }, 'user').state!
  try {
    db.prepare('INSERT INTO charts VALUES (?,?,?)').run(
      'a',
      target.objectId,
      JSON.stringify(snapshot)
    )
    db.prepare('INSERT INTO citations VALUES (?,?,?,?)').run(
      'a',
      target.objectId,
      revision,
      evidence
    )
    db.prepare('INSERT INTO tails VALUES (?,?,?)').run(
      'a',
      target.objectId,
      JSON.stringify({
        cursor: 4,
        revision: 2,
        last: { timestamp: 0, close: 7 }
      })
    )
    upgradeInvestment(path)
    const current = run({ action: 'read-selection' })
    expect(current.studies.map((s) => s.origin.type)).toEqual([
      'EMA',
      'VOL',
      'MA_RIBBON',
      'BB',
      'MACD',
      'KDJ',
      'RSI'
    ])
    expect(current.studies[0]).toMatchObject({
      id: 'legacy-EMA',
      author: 'legacy',
      params: { length: 6, length2: 12, length3: 20 }
    })
    expect(
      JSON.parse(String(db.prepare('SELECT data FROM tails').get()?.data)).summary
    ).toMatchObject({ barCount: 1, close: 7, cursor: 4 })
    run({
      action: 'study-update',
      id: 'legacy-EMA',
      patch: { params: { length: 9 } },
      layoutRevision: 0
    })
    const reopened = new ChartStore(db).run(
      'a',
      { ...target, command: { action: 'read-selection' } },
      'user'
    ).state!
    expect(reopened).toMatchObject({ layoutRevision: 1, revision: 2, bars: [{ close: 7 }] })
    expect(reopened.studies[0].params).toMatchObject({ length: 9, length2: 12, length3: 20 })
    expect(run({ action: 'read-selection', revision }).selection?.studyValues).toBeUndefined()
    expect(db.prepare('SELECT data FROM citations').get()?.data).toBe(evidence)
  } finally {
    store.close()
    rmSync(directory, { recursive: true, force: true })
  }
})

it('keeps templates and layout writes atomic and protects adopted studies through every edit path', () => {
  const store = new ChartStore(':memory:')
  const run = (command: ChartCommand, author: 'user' | 'agent' = 'agent', check?: () => void) =>
    store.run('a', ChartParams.parse({ ...target, command }), author, check).state!
  try {
    const first = run({ action: 'study-add', type: 'EMA', layoutRevision: 0 })
    const id = first.studies[1].id
    const save = { action: 'template-save', name: 'Daily', layoutRevision: 1 } as const
    const deny = () => {
      throw new Error('denied')
    }
    expect(() => run(save, 'agent', deny)).toThrow('denied')
    expect(run({ action: 'read-selection' }).templates).toEqual([])
    expect(run(save).cursor).toBe(first.cursor)
    expect(
      store.run('b', { ...target, command: { action: 'template-list' } }, 'user').templates
    ).toEqual([])
    run({ action: 'study-add', type: 'EMA', layoutRevision: 1 })
    expect(() => run({ action: 'indicator', study: 'EMA', enabled: false })).toThrow(
      'Multiple studies'
    )
    const apply = {
      action: 'template-apply',
      name: 'Daily',
      layoutRevision: 2,
      templateVersion: 1
    } as const
    expect(() => run(apply, 'agent', deny)).toThrow('denied')
    expect(run({ action: 'read-selection' }).studies).toHaveLength(3)
    const applied = run(apply)
    expect(applied.layoutRevision).toBe(3)
    expect(applied.studies).toHaveLength(2)
    expect(applied.studies[1].id).not.toBe(id)
    expect(() => run(apply)).toThrow('Chart layout changed')
    const adopted = run(
      {
        action: 'study-update',
        layoutRevision: 3,
        id: applied.studies[1].id,
        patch: { visible: false }
      },
      'user'
    )
    expect(adopted.studies[1]).toMatchObject({
      author: 'agent',
      adoptedByUser: true,
      visible: false
    })
    expect(() => run({ ...apply, layoutRevision: 4 })).toThrow('protected')
    expect(() => run({ action: 'indicator', study: 'EMA', enabled: false })).toThrow('protected')
    expect(() =>
      run({ action: 'study-remove', layoutRevision: 4, id: applied.studies[1].id })
    ).toThrow('protected')
    store.run(
      'a',
      {
        ...target,
        objectId: 'unopened',
        command: { action: 'template-delete', name: 'Daily', layoutRevision: 0, templateVersion: 1 }
      },
      'agent'
    )
    expect(store.run('a', { ...target, command: { action: 'list' } }, 'user').objects).toEqual([
      'sample'
    ])
  } finally {
    store.close()
  }
})

it('freezes a one-bar RSI from full history and compares corrections before the selection using the saved length', () => {
  const store = new ChartStore(':memory:')
  const run = (command: ChartCommand) => store.run('a', { ...target, command }, 'user')
  try {
    run({
      action: 'load',
      tf: '1m',
      source: 'test',
      bars: [1, 3, 2].map((close, i) => ({ timestamp: i * 60000, close }))
    })
    const id = run({
      action: 'study-add',
      type: 'RSI',
      patch: { params: { length: 2 } },
      layoutRevision: 1
    }).state!.studies[1].id
    const request = {
      action: 'select',
      revision: 1,
      layoutRevision: 2,
      tf: '1m',
      from: 120000,
      to: 120000
    } as const
    expect(() => run({ ...request, layoutRevision: 1 })).toThrow('Chart layout changed')
    const selection = run(request).state!.selection!
    expect(selection.previousClose).toBe(3)
    const revision = selection.id
    expect(selection.studyValues?.[id][0].rsi).toBeCloseTo(66.6666666667, 8)
    run({
      action: 'stream',
      seq: 1,
      streamId: 'a',
      frames: [{ type: 'correct', baseRevision: 1, bar: { timestamp: 0, close: 2 } }]
    })
    run({ action: 'study-update', id, layoutRevision: 2, patch: { params: { length: 14 } } })
    const pinned = run({ action: 'study-values', id, revision })
    expect(pinned.page?.values[0].plots.rsi).toBeCloseTo(66.6666666667, 8)
    const compared = run({ action: 'compare', revision }).comparison!
    expect(compared).toMatchObject({
      bars: [],
      edits: [id],
      plots: [{ plot: 'rsi', timestamp: 120000, after: 50 }]
    })
  } finally {
    store.close()
  }
})

it('merges a capped aggregate delta including both changed edge buckets and rejects a missing predecessor', () => {
  const store = new ChartStore(':memory:')
  const run = (command: ChartCommand) => store.run('a', { ...target, command }, 'agent')
  try {
    run({
      action: 'load',
      source: 'fixture',
      tf: '1m',
      bars: Array.from({ length: 10000 }, (_, i) => ({ timestamp: i * 60000, close: i, volume: 1 }))
    })
    const before = run({ action: 'timeframe', tf: '5m' }).state!
    const result = run({
      action: 'stream',
      streamId: 's',
      seq: 1,
      frames: [{ type: 'bar', bar: { timestamp: 600000000, close: 42, volume: 3 } }]
    })
    const tail = result.stream!.tail!
    expect(tail.bars).toHaveLength(2)
    const loaded = { ...before, scopeKey: 'a' }
    const notice = {
      workspace: 'work',
      scopeKey: 'a',
      objectRef: before.objectRef,
      cursor: result.stream!.cursor,
      tail
    }
    const merged = applyChartTail(loaded, notice)!
    expect(merged.bars[0]).toMatchObject({ timestamp: 0, volume: 4 })
    expect(merged.bars.at(-1)).toMatchObject({ timestamp: 600000000, close: 42, volume: 3 })
    expect(merged.bars).toEqual(result.state!.bars)
    expect(applyChartTail(loaded, { ...notice, scopeKey: 'different-folder' })).toBeUndefined()
    expect(applyChartTail(loaded, { ...notice, cursor: notice.cursor + 1 })).toBeUndefined()
  } finally {
    store.close()
  }
})

it('reports a method-only edit without recalculating frozen evidence with the new average', () => {
  const store = new ChartStore(':memory:')
  const run = (command: ChartCommand) => store.run('a', { ...target, command }, 'user')
  try {
    run({
      action: 'load',
      tf: '1m',
      source: 'test',
      bars: [
        { timestamp: 0, close: 1 },
        { timestamp: 60000, close: 4 }
      ]
    })
    const id = run({
      action: 'study-add',
      type: 'SMA',
      patch: { params: { length: 2 } },
      layoutRevision: 1
    }).state!.studies[1].id
    const revision = run({
      action: 'select',
      revision: 1,
      layoutRevision: 2,
      tf: '1m',
      from: 60000,
      to: 60000
    }).state!.selection!.id
    run({ action: 'study-update', id, layoutRevision: 2, averageType: 'WMA', patch: {} })
    expect(run({ action: 'compare', revision }).comparison).toMatchObject({
      edits: [id],
      plots: []
    })
    expect(run({ action: 'study-values', id, revision }).page?.values[0].plots).toEqual({
      sma: 2.5
    })
  } finally {
    store.close()
  }
})
