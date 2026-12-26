import { upgradeInvestment } from '../upgrade/investment'
import { createInvestmentV1 } from '../upgrade/investment.test-fixture'
import { createHash, randomUUID } from 'node:crypto'
import { mkdtemp, realpath, rename, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { beforeEach, afterEach, expect, it, vi } from 'vitest'
import { PortfolioParams, portfolioFrame } from '../../../shared/rpc-contract/loupist-params'
import Database from '../../sqlite/sync-database'
import { connect } from '../storage/database'
import { runBooks } from './ledger'

let directory: string
let profile: Awaited<ReturnType<typeof connect>>
beforeEach(async () => {
  directory = await realpath(await mkdtemp(join(tmpdir(), 'loupist-books-')))
  profile = await connect(directory, 'journal')
})
afterEach(async () => {
  profile.close()
  await rm(directory, { recursive: true, force: true })
})

async function reopen() {
  profile.close()
  profile = await connect(directory)
}

function send(action: string, fields: object = {}) {
  const request = PortfolioParams.parse({
    selector: 'id:fixture',
    requestId: randomUUID(),
    action,
    ...fields
  })
  return profile.run({ op: 'books', id: 0, scope: 'test', policy: {}, request }).books!
}

function run(action: string, fields: object = {}) {
  return send(action, fields).result
}

const row = (positionId: string) => ({
  positionId,
  name: 'Example',
  unit: 'shares',
  quantity: { value: '1', scale: 0 }
})
const header = {
  schema: 'portfolio.v1',
  book: 'demo',
  stream: 'prices',
  seq: 1,
  observedUs: 42,
  baseRevision: 0
}
const first = {
  ...header,
  kind: 'snapshot',
  complete: true
}

it('reopens a v0.3.x position and refuses to overwrite a malformed holding', async () => {
  run('stream', { frame: { ...first, holdings: [row('legacy')] } })
  const db = new Database(join(directory, 'loupist.sqlite'))
  try {
    const update = db.prepare("UPDATE positions SET body=? WHERE position='legacy'")
    update.run(
      '{"positionId":"legacy","name":"株式","unit":"shares","quantity":{"value":"9007199254740993.25","scale":2}}'
    )
    await reopen()
    expect(run('list')).toMatchObject({
      books: [
        {
          positions: [
            {
              name: '株式',
              quantity: { value: '9007199254740993.25', scale: 2 }
            }
          ]
        }
      ]
    })
    for (const invalid of [
      '{',
      'null',
      '{"positionId":"legacy","quantity":false}',
      '{"positionId":"legacy","name":"株式","unit":"shares","quantity":{"value":"9007199254740993","scale":2}}'
    ]) {
      update.run(invalid)
      expect(() => run('delete', { book: 'demo' })).toThrow('corrupt')
      expect(db.prepare('SELECT body FROM positions').get()?.body).toBe(invalid)
    }
  } finally {
    db.close()
  }
})

it('reports new live positions once across replay and stream recovery', async () => {
  const initial = { ...first, holdings: [row('a')] }
  expect(send('stream', { frame: initial }).newPositionAt).toBeUndefined()
  const frame = {
    ...initial,
    seq: 2,
    baseRevision: 1,
    observedUs: 12000,
    holdings: [row('a'), row('b')]
  }
  expect(send('stream', { frame }).newPositionAt).toBe(12)
  await reopen()
  expect(send('stream', { frame }).newPositionAt).toBeUndefined()
  const recovery = { ...frame, seq: 4, baseRevision: 2, holdings: [row('b'), row('c')] }
  expect(send('stream', { frame: recovery }).newPositionAt).toBeUndefined()
})

it('replays the original resnapshot decision after a replacement stream advances the book', async () => {
  await reopen()
  const book = first.book
  run('create', { book, mode: 'paper' })
  const delta = { ...header, kind: 'delta', baseRevision: 1, removed: [], upserts: [row('a')] }
  const missing = { requestId: 'initial', frame: delta }
  const failure = send('ingest', missing)
  expect(failure.result).toMatchObject({
    status: 'resnapshot_required',
    reason: 'initial_snapshot_required',
    currentRevision: 1,
    currentStream: '',
    currentSeq: 0,
    expectedKind: 'snapshot',
    cursor: 2
  })
  expect(run('list')).toMatchObject({ books: [{ positions: [], stale: false }] })
  run('stream', { frame: { ...first, holdings: [row('b')], baseRevision: 1 } })
  const gap = { requestId: 'gap', frame: { ...delta, baseRevision: 2, seq: 3 } }
  const rejected = send('stream', gap)
  expect(rejected.result).toMatchObject({
    status: 'resnapshot_required',
    reason: 'sequence_gap',
    currentRevision: 2,
    currentStream: 'prices',
    currentSeq: 1,
    expectedKind: 'snapshot',
    cursor: 4
  })
  expect(run('list')).toMatchObject({ books: [{ positions: [row('b')], stale: true }] })
  run('stream', { frame: { ...first, stream: 'recovery', holdings: [row('a')], baseRevision: 2 } })
  await reopen()
  expect(send('ingest', missing)).toEqual({ result: failure.result, change: undefined })
  expect(send('stream', gap)).toEqual({ result: rejected.result, change: undefined })
  expect(run('list')).toMatchObject({ cursor: 5, books: [{ positions: [row('a')], stale: false }] })
})

it('publishes a change per new mark and keeps revision and history flat across restart', async () => {
  await reopen()
  const book = first.book
  const mark = (observedUs: number, price: number) => {
    const money = (value: number) => ({
      unit: 'USD',
      currency: 'USD',
      observedUs,
      amount: { value: String(value), scale: 0 }
    })
    return {
      ...row('a'),
      valuation: money(price),
      unrealizedPnl: money(price - 100),
      quote: { price, observedUs }
    }
  }
  run('stream', { frame: { ...first, holdings: [row('a'), row('b')] } })
  const history = run('history', { book })
  const snapshot = {
    ...first,
    seq: 2,
    baseRevision: 1,
    observedUs: 43,
    holdings: [row('b'), mark(43, 105)]
  }
  expect(send('ingest', { frame: snapshot }).change).toMatchObject({
    status: 'committed',
    revision: 1,
    cursor: 2
  })
  expect(run('list')).toMatchObject({
    books: [{ revision: 1, seq: 2, positions: [row('b'), mark(43, 105)] }]
  })
  const frame = {
    ...header,
    kind: 'delta',
    seq: 3,
    baseRevision: 1,
    observedUs: 44,
    upserts: [mark(44, 95)],
    removed: []
  }
  expect(() => run('stream', { marksOnly: true, frame: { ...frame, removed: ['b'] } })).toThrow(
    'holdings_changed'
  )
  const tick = send('stream', { frame })
  expect(tick.change).toMatchObject({ status: 'committed', mode: 'live', revision: 1, cursor: 3 })
  await reopen()
  const replay = send('stream', { frame, marksOnly: true })
  expect(replay.change).toBeUndefined()
  expect(replay.result).toEqual(tick.result)
  expect(run('list')).toMatchObject({
    books: [{ revision: 1, seq: 3, observedUs: 44, positions: [row('b'), mark(44, 95)] }]
  })
  expect(run('summary')).toMatchObject({
    summary: [
      { valuation: [{ amount: { value: '95' } }], unrealizedPnl: [{ amount: { value: '-5' } }] }
    ]
  })
  expect(run('history', { book })).toEqual({ ...history, cursor: 3 })
})

it('undo skips paper marks and restores the exact pre-trade rows of an inverse delta', async () => {
  await reopen()
  const book = first.book
  const basis = (value: string, observedUs: number) => ({
    amount: { value, scale: 0 },
    currency: 'KRW',
    unit: 'KRW',
    observedUs
  })
  const a = { ...row('a'), costBasis: basis('100', 42) }
  const b = { ...row('b'), quote: { price: 5, observedUs: 42 } }
  run('create', { book, mode: 'paper' })
  run('ingest', { frame: { ...first, baseRevision: 1, holdings: [a, b] } })
  const delta = {
    ...header,
    kind: 'delta',
    baseRevision: 2,
    seq: 2,
    observedUs: 43,
    removed: [],
    upserts: [{ ...a, costBasis: basis('101', 43) }]
  }
  expect(() => run('ingest', { frame: delta, marksOnly: true })).toThrow('holdings_changed')
  expect(run('ingest', { frame: delta })).toMatchObject({ revision: 3 })
  const frame = {
    ...first,
    baseRevision: 3,
    seq: 3,
    observedUs: 44,
    holdings: [
      { ...b, quote: { price: 6, observedUs: 44 } },
      { ...a, costBasis: basis('101', 44) }
    ]
  }
  expect(run('stream', { frame, marksOnly: true })).toMatchObject({ revision: 3, mode: 'paper' })
  await reopen()
  run('undo', { book, expectedRevision: 3 })
  expect(run('list')).toMatchObject({
    books: [{ revision: 4, undoRevision: 2, stale: true, seq: 1, positions: [a, b] }]
  })
  expect(run('history', { book })).toMatchObject({
    history: [
      { action: 'undo', revertedRevision: 3 },
      { action: 'delta', revision: 3, seq: 2, upserts: 1 },
      { action: 'snapshot', revision: 2 },
      { action: 'create', revision: 1 }
    ]
  })
})

it('preserves paper metadata and exact, separately denominated measurements across delete and repeated undo', async () => {
  await reopen()
  const book = 'demo'
  const money = (value: string, currency: string) => ({
    amount: { value, scale: value.split('.')[1]?.length ?? 0 },
    currency,
    unit: currency,
    observedUs: 40
  })
  run('create', { book, name: 'Original', mode: 'paper' })
  run('rename', { book, name: 'Renamed' })
  const holdings = [
    {
      ...row('a'),
      valuation: money('9007199254740993.5', 'USDT'),
      unrealizedPnl: money('-0.04', 'USDT')
    },
    { ...row('b'), valuation: money('0.05', 'USDT') },
    { ...row('c'), valuation: money('1', 'USDC') }
  ]
  run('ingest', { frame: { ...first, baseRevision: 2, holdings } })
  run('delete', { book, expectedRevision: 3 })
  await reopen()
  expect(run('list', { book })).toMatchObject({
    books: [],
    deletedBooks: [{ name: 'Renamed', revision: 4 }]
  })
  run('undo', { book })
  expect(run('summary', { book })).toMatchObject({
    summary: [
      {
        mode: 'paper',
        name: 'Renamed',
        positionCount: 3,
        valuation: [
          { currency: 'USDT', count: 2, amount: { value: '9007199254740993.55' } },
          { currency: 'USDC', amount: { value: '1' } }
        ],
        unrealizedPnl: [{ currency: 'USDT', count: 1, amount: { value: '-0.04' } }]
      }
    ]
  })
  run('undo', { book })
  run('undo', { book })
  expect(run('list', { book })).toMatchObject({
    books: [{ name: 'Original', revision: 7, positions: [] }]
  })
  run('undo', { book })
  expect(run('list')).toMatchObject({ books: [], deletedBooks: [{ revision: 8, undoRevision: 0 }] })
  expect(() => run('undo', { book })).toThrow('no_history')
  expect(run('create', { book, mode: 'live' })).toMatchObject({ mode: 'live', revision: 9 })
})

it('keeps deletion reversible when restoring a book would exceed the active limit', () => {
  const book = 'original'
  run('create', { book, mode: 'live' })
  run('delete', { book })
  for (let i = 0; i < 32; i++) {
    run('create', { book: `new-${i}`, mode: 'live' })
  }
  expect(() => run('undo', { book })).toThrow('book_limit')
  run('delete', { book: 'new-0' })
  expect(run('undo', { book, expectedRevision: 2 })).toMatchObject({ revision: 3 })
})

it('migrates and discards a saved proposal after a clock rollback but refuses to apply it', async () => {
  const path = join(directory, 'legacy.sqlite')
  const db = createInvestmentV1(path)
  const observedUs = (Date.now() + 600_000) * 1000
  const frame = { ...first, observedUs, holdings: [row('a')] }
  const clock = vi.spyOn(Date, 'now').mockReturnValue(observedUs / 1000)
  try {
    const request = PortfolioParams.parse({
      selector: 'id:fixture',
      requestId: 'skew',
      action: 'propose',
      frame
    })
    for (const scope of ['other', 'test']) {
      runBooks(db, { op: 'books', scope, policy: {}, request }, () => {})
    }
  } finally {
    clock.mockRestore()
    db.close()
  }
  upgradeInvestment(path, { approvedBookScopes: new Set(['other', 'test']) })
  profile.close()
  await rename(path, join(directory, 'loupist.sqlite'))
  profile = await connect(directory)
  const listed = run('list')
  if (!('pending' in listed)) {
    throw new Error('missing proposals')
  }
  expect(listed.pending).toMatchObject([{ frame: { book: 'demo-2', observedUs } }])
  expect(run('summary')).toMatchObject({ summary: [] })
  const proposalId = listed.pending[0].id
  expect(() => run('apply', { proposalId, expectedRevision: 0 })).toThrow('future_observation')
  expect(() => run('ingest', { frame })).toThrow('future_observation')
  expect(run('discard', { proposalId })).toMatchObject({ status: 'discarded' })
  await reopen()
  expect(run('list')).toMatchObject({ books: [], pending: [] })
})

it('migrates colliding project books once without merging positions, stream receipts or undo history', async () => {
  profile.close()
  const path = join(directory, 'loupist.sqlite')
  await rm(path)
  const db = createInvestmentV1(path)
  try {
    for (const project of ['a', 'b']) {
      const head = {
        book: 'demo',
        revision: 1,
        observedUs: 42,
        seq: 1,
        stream: 'prices',
        stale: false
      }
      db.prepare('INSERT INTO books VALUES(?,?,?)').run(project, 'demo', JSON.stringify(head))
      db.prepare('INSERT INTO positions VALUES(?,?,?,?,?)').run(
        project,
        'demo',
        project,
        0,
        JSON.stringify(row(project))
      )
      const before = { ...head, revision: 0, positions: [], observedUs: 0, seq: 0, stream: '' }
      db.prepare('INSERT INTO commits VALUES(?,?,?,?,?)').run(
        project,
        'demo',
        1,
        JSON.stringify(before),
        project
      )
      const frame = portfolioFrame.parse({ ...first, holdings: [row(project)] })
      const hash = createHash('sha256').update(JSON.stringify(frame)).digest('hex')
      const receipt = {
        objectRef: 'demo',
        cursor: 1,
        revision: 1,
        status: 'committed',
        requestId: project
      }
      db.prepare('INSERT INTO streams VALUES(?,?,?,?,?,?)').run(
        project,
        'demo',
        'prices',
        1,
        hash,
        JSON.stringify(receipt)
      )
    }
  } finally {
    db.close()
  }
  expect(() => upgradeInvestment(path)).toThrow('recovery_required')
  upgradeInvestment(path, { approvedBookScopes: new Set(['a', 'b']) })
  profile = await connect(directory)

  expect(run('list')).toMatchObject({
    books: [
      { book: 'demo', positions: [row('a')] },
      { book: 'demo-2', positions: [row('b')] }
    ]
  })
  await reopen()
  expect(
    run('stream', { frame: { ...first, book: 'demo-2', holdings: [row('b')] } })
  ).toMatchObject({ requestId: 'b', objectRef: 'demo-2', revision: 1 })
  const book = 'demo-2'
  const history = run('history', { book })
  run('ingest', {
    frame: {
      ...first,
      book,
      seq: 2,
      baseRevision: 1,
      holdings: [{ ...row('b'), quote: { price: 10 } }]
    }
  })
  expect(run('history', { book })).toMatchObject({
    history: [{ action: 'legacy', seq: 1, revision: 1 }]
  })
  expect(run('history', { book })).toEqual({ ...history, cursor: 1 })
  run('undo', { book: 'demo-2' })
  expect(run('list')).toMatchObject({
    books: [
      { book: 'demo', positions: [row('a')] },
      { book: 'demo-2', revision: 2, positions: [] }
    ]
  })
})

it('keeps the latest full account when empty or older snapshots arrive after a price change', async () => {
  const holdings = Array.from({ length: 1025 }, (_, index) => row(String(index)))
  const initial = run('stream', { frame: { ...first, holdings } })
  expect(initial).toMatchObject({ status: 'committed', revision: 1 })
  const newer = {
    ...header,
    kind: 'delta',
    baseRevision: 1,
    seq: 2,
    observedUs: 43,
    upserts: [{ ...row('0'), quote: { price: 7 } }],
    removed: []
  }
  expect(run('stream', { frame: newer })).toMatchObject({ status: 'committed', revision: 1 })
  const stale = { ...first, baseRevision: 1, seq: 3 }
  expect(() => run('stream', { frame: { ...stale, observedUs: 44, holdings: [] } })).toThrow(
    'empty_snapshot_requires_explicit_removals'
  )
  expect(run('stream', { frame: { ...stale, holdings: [row('0')] } })).toMatchObject({
    status: 'resnapshot_required',
    reason: 'timestamp_regression'
  })
  await reopen()
  const snapshot = run('list')
  if (!('books' in snapshot)) {
    throw new Error('missing book')
  }
  expect(snapshot.books[0].positions).toHaveLength(1025)
  expect(snapshot.books[0].positions[0].quote?.price).toBe(7)
})
