import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { ChartParams, type ChartCommand } from '../../shared/rpc-contract/chart-params'
import { ChartStore } from './chart-store'
import Database from '../sqlite/sync-database'

const source = `study("Gap")
n = input.int(2, minval=1)
plot(close - ta.sma(close, n), key="gap")
signal(close > close[1], "Rise", key="rise")`
const slug = 'gap'
const target = { selector: 'id:workspace', objectId: 'SYNTH' }
function request(command: ChartCommand) {
  return ChartParams.parse({ ...target, command })
}

it('reopens original rows and version without source, library, live history or a runnable program', () => {
  const root = mkdtempSync(join(tmpdir(), 'chart-script-'))
  const file = join(root, 'charts.sqlite')
  let store = new ChartStore(file)
  try {
    const run = (command: ChartCommand) => store.run('first', request(command), 'user')
    run({
      action: 'load',
      tf: '1m',
      source: 'Fixture',
      bars: [
        { timestamp: 0, close: 1 },
        { timestamp: 60000, close: 5 },
        { timestamp: 120000, close: 11 }
      ]
    })
    const applied = run({ action: 'script-attach', slug, source, layoutRevision: 1 }).script!
    const { id } = applied.study!
    const selection = run({
      action: 'select',
      tf: '1m',
      from: 120000,
      to: 120000,
      revision: 1,
      layoutRevision: 2
    }).state!.selection!
    const revision = selection.id
    const edit = run({
      action: 'script-revise',
      slug,
      id,
      expectedHash: applied.versionHash!,
      layoutRevision: 2,
      source: source.replace('close - ta.sma(close, n)', 'n * close')
    }).script!
    expect(edit.versionHash).not.toEqual(applied.versionHash)
    run({ action: 'script-delete', slug, expectedHash: edit.versionHash! })
    run({ action: 'load', tf: '1m', source: 'Replaced', bars: [{ timestamp: 120000, close: 17 }] })
    expect(run({ action: 'compare', revision }).comparison).toMatchObject({
      edits: [id],
      plots: [
        { plot: 'gap', before: 3 },
        { plot: 'rise', before: 1 }
      ]
    })
    store.close()
    const db = new Database(file)
    db.prepare('DELETE FROM records WHERE family=?').run('chart_scripts')
    db.prepare(
      "UPDATE charts SET data=json_set(data,'$.studies[#-1].origin.source',?) WHERE scope=?"
    ).run(source, 'first')
    store = new ChartStore(db)
    expect(() => run({ action: 'study-list' })).toThrow('Invalid script version')
    expect(run({ action: 'read-selection', revision }).current).toBeUndefined()
    db.prepare('DELETE FROM charts WHERE scope=?').run('first')
    const frozen = run({ action: 'study-values', revision, id }).page!
    expect(frozen.values).toEqual([{ timestamp: 120000, plots: { gap: 3, rise: 1 } }])
    expect(frozen.study.origin).toMatchObject({ versionHash: applied.versionHash, slug })
    expect(frozen.study.origin).not.toHaveProperty('source')
    expect(() =>
      store.run('second', request({ action: 'read-selection', revision }), 'user')
    ).toThrow('Unknown citation')
  } finally {
    store.close()
    rmSync(root, { recursive: true, force: true })
  }
})

it('rolls back a combined library and chart edit on denied commit and revises an adopted script without changing its ownership', () => {
  const store = new ChartStore(':memory:')
  const run = (command: ChartCommand, actor: 'agent' | 'user' = 'agent', check?: () => void) =>
    store.run('scope', { ...request(command), objectId: 'LUMA' }, actor, check)
  try {
    const create = { action: 'script-attach', slug, source, layoutRevision: 0 } as const
    expect(() =>
      run(create, 'agent', () => {
        throw new Error('denied')
      })
    ).toThrow('denied')
    expect(run({ action: 'script-list' }).script?.scripts).toEqual([])
    expect(run({ action: 'list' }).objects).toEqual([])
    const attached = run(create).script!
    const id = attached.study!.id
    run({ action: 'study-update', layoutRevision: 1, id, patch: { params: { n: 3 } } }, 'user')
    const changed = source.replace('n = input.int(2', 'n = input.int(3')
    const revised = run({
      action: 'script-revise',
      id,
      layoutRevision: 2,
      slug,
      expectedHash: attached.versionHash!,
      source: changed
    })
    expect(revised.script?.study?.adoptedByUser).toBe(true)
    expect(run({ action: 'script-get', slug }).script?.script?.source).toEqual(changed)
    expect(run({ action: 'study-list' }).state?.layoutRevision).toEqual(3)
    expect(() =>
      run({ action: 'script-delete', slug, expectedHash: attached.versionHash! })
    ).toThrow('Script changed')
  } finally {
    store.close()
  }
})

it('keeps the previous usable inputs when a new value invalidates a series window', () => {
  const store = new ChartStore(':memory:')
  const run = (command: ChartCommand) =>
    store.run('scope', { ...request(command), objectId: 'LUMA' }, 'agent')
  try {
    const attached = run({
      action: 'script-attach',
      slug,
      source: 'study("Average")\nn=input.int(2)\nplot(ta.sma(close, n))',
      layoutRevision: 0
    }).script!
    const id = attached.study!.id
    expect(() =>
      run({ action: 'study-update', layoutRevision: 1, id, patch: { params: { n: -1 } } })
    ).toThrow(/INVALID_INPUT at 3:/)
    const latest = run({ action: 'study-values', id })
    expect(latest.page?.study.params).toEqual({ n: 2 })
    expect(latest.state?.layoutRevision).toBe(1)
  } finally {
    store.close()
  }
})

it('restores a replaced or deleted library version without moving charts or templates', () => {
  const store = new ChartStore(':memory:')
  const run = (command: ChartCommand, actor: 'agent' | 'user' = 'user', check?: () => void) =>
    store.run('scope', { ...request(command), objectId: 'LUMA' }, actor, check)
  try {
    const first = run({ action: 'script-attach', slug, source, layoutRevision: 0 }).script!
    const versionHash = first.versionHash!
    const id = first.study!.id
    run({ action: 'template-save', name: 'Pinned', layoutRevision: 1 })
    const second = run({
      action: 'script-put',
      slug,
      expectedHash: versionHash,
      source: source.replace('Gap', 'Change')
    }).script!.versionHash!
    const restore = { action: 'script-restore', slug, versionHash, expectedHash: second } as const
    expect(() => run({ ...restore, expectedHash: versionHash })).toThrow('Script changed')
    expect(() => run(restore, 'agent')).toThrow('User script is protected')
    expect(() =>
      run(restore, 'user', () => {
        throw new Error('denied')
      })
    ).toThrow('denied')
    expect(run({ action: 'script-history' }).script?.history).toEqual([
      {
        slug,
        name: 'Gap',
        versionHash,
        currentHash: second,
        author: 'user',
        archivedAt: expect.any(Number)
      }
    ])
    expect(run({ action: 'script-get', slug, versionHash }).script?.script?.source).toBe(source)
    expect(() =>
      store.run('other', request({ action: 'script-get', slug, versionHash }), 'user')
    ).toThrow('Unknown script')
    expect(run(restore).script?.script?.source).toBe(source)
    run({ action: 'script-delete', slug, expectedHash: versionHash })
    expect(run({ action: 'script-list' }).script?.scripts).toEqual([])
    expect(run({ action: 'script-get', id }).script?.script?.source).toBe(source)
    expect(
      run({ action: 'script-restore', slug, versionHash: second }).script?.script?.manifest.name
    ).toBe('Change')
    const applied = run({
      action: 'template-apply',
      name: 'Pinned',
      layoutRevision: 1,
      templateVersion: 1
    })
    const copy = applied.state?.studies.find((study) => study.origin.kind === 'script')
    expect(copy?.origin).toMatchObject({ slug, versionHash, source })
    expect(copy?.id).not.toBe(id)
  } finally {
    store.close()
  }
})
