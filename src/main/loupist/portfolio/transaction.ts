import { createHash, randomUUID } from 'node:crypto'
import {
  maxPortfolioFrameBytes,
  maxPortfolioPositions,
  portfolioFrame,
  type PortfolioRequest,
  type PortfolioFrame
} from '../../../shared/rpc-contract/loupist-params'
import type {
  Book,
  Proposal,
  PortfolioCommit,
  PortfolioReceipt,
  PortfolioSnapshot
} from '../../../shared/loupist/portfolio'
import { requireThat } from '../contract'
import type { Ledger } from './ledger'
import { sameHolding } from './history'
import { summarize } from './summary'

export function digest(value: unknown) {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex')
}
function initial(book: string): Book {
  return {
    book,
    name: book,
    mode: 'live',
    revision: 0,
    positions: [],
    observedUs: 0,
    seq: 0,
    stream: '',
    stale: false
  }
}
function preview(prior: Book, frame: PortfolioFrame) {
  const next = new Map(prior.positions.map((row) => [row.positionId, row]))
  if (frame.kind === 'snapshot') {
    next.clear()
    for (const row of frame.holdings) {
      next.set(row.positionId, row)
    }
  } else {
    for (const id of frame.removed) {
      requireThat(next.delete(id), 'unknown_position')
    }
    for (const row of frame.upserts) {
      next.set(row.positionId, row)
    }
  }
  requireThat(next.size <= maxPortfolioPositions, 'too_many_positions')
  const marksOnly =
    prior.revision > 0 &&
    next.size === prior.positions.length &&
    prior.positions.every((row) => sameHolding(row, next.get(row.positionId)))
  const draft: Proposal = {
    id: randomUUID(),
    frame,
    digest: digest(frame),
    before: prior.positions,
    after: [...next.values()],
    expires: Date.now() + 900000
  }
  return { draft, marksOnly }
}

function resnapshotReason(
  prior: Book,
  frame: PortfolioFrame,
  last?: number
): PortfolioReceipt['reason'] {
  if (last !== undefined && frame.seq <= last) {
    return 'sequence_gap'
  }
  if (frame.kind !== 'delta') {
    return frame.observedUs < prior.observedUs ? 'timestamp_regression' : undefined
  }
  if (!prior.stream) {
    return 'initial_snapshot_required'
  }
  if (prior.stale) {
    return 'stale_book'
  }
  if (prior.stream !== frame.stream) {
    return 'stream_mismatch'
  }
  if (prior.seq + 1 !== frame.seq) {
    return 'sequence_gap'
  }
  return frame.observedUs < prior.observedUs ? 'timestamp_regression' : undefined
}

function undo(state: Ledger, prior: Book): Book {
  const previous = state.previous(prior.book, prior.undoRevision ?? prior.revision, prior)
  requireThat(previous, 'no_history')
  return {
    ...previous,
    undoRevision: previous.undoRevision ?? previous.revision,
    stale:
      previous.stale ||
      !!prior.deleted ||
      prior.stream !== previous.stream ||
      prior.seq !== previous.seq
  }
}

export function transact(state: Ledger, req: PortfolioRequest) {
  const cursor = state.cursor
  const { requestId, action } = req
  if (req.action === 'history') {
    return { cursor, history: state.history(req.book, req.beforeRevision, req.limit) }
  }
  if (req.action === 'summary') {
    return {
      cursor,
      summary: state
        .books(req.book)
        .filter((book) => !book.deleted)
        .map(summarize)
    }
  }
  const old = state.receipt(requestId)
  if (req.action === 'list') {
    const books = state.books(req.book)
    const result: PortfolioSnapshot = {
      books: books.filter((book) => !book.deleted),
      deletedBooks: books
        .filter((book) => book.deleted)
        .map(({ positions: _positions, ...head }) => head),
      superseded: state.superseded.filter((p) => !req.book || p.frame.book === req.book),
      pending: state.pending.filter((p) => !req.book || p.frame.book === req.book),
      cursor,
      receipt: old?.receipt
    }
    return result
  }
  const hash = digest({ ...req, selector: undefined })
  if (old) {
    requireThat(old.hash === hash, 'request_conflict')
    return old.receipt
  }
  const pending =
    'proposalId' in req ? state.pending.find((p) => p.id === req.proposalId) : undefined
  const id = 'frame' in req ? req.frame.book : 'book' in req ? req.book : pending?.frame.book
  requireThat(id, 'unknown_proposal')
  const stored = state.books(id)[0]
  const prior = stored ?? initial(id)
  const receipt: PortfolioReceipt = {
    objectRef: id,
    requestId,
    cursor: cursor + 1,
    revision: prior.revision,
    status: 'proposed'
  }
  const save = (status: PortfolioReceipt['status']) => {
    receipt.status = status
    state.save(hash, receipt)
    return receipt
  }
  if (req.action === 'discard') {
    state.discard(req.proposalId)
    return save('discarded')
  }
  if ('expectedRevision' in req && req.expectedRevision !== undefined) {
    requireThat(req.expectedRevision === prior.revision, 'stale')
  }
  const commit = (book: Book, operation: PortfolioCommit['action'] | 'marks', draft?: Proposal) => {
    if (operation !== 'marks') {
      book.revision = prior.revision + 1
      book.committedUs = Date.now() * 1000
      if (operation !== 'undo') {
        book.undoRevision = book.revision
      }
    }
    receipt.status = 'committed'
    receipt.revision = book.revision
    receipt.mode = book.mode
    if (operation === 'create') {
      receipt.committedUs = book.committedUs
    }
    state.commit(book, prior, operation, receipt, draft)
    return save('committed')
  }
  if (action === 'create') {
    requireThat(!stored || stored.deleted, 'book_exists')
    const created = { ...initial(id), name: req.name ?? id, mode: req.mode }
    if (!stored) {
      prior.deleted = true
      prior.mode = created.mode
      prior.name = created.name
    }
    return commit(created, 'create')
  }
  if (action === 'undo') {
    requireThat(stored, 'unknown_book')
    return commit(undo(state, prior), 'undo')
  }
  requireThat(!prior.deleted, 'unknown_book')
  if (action === 'rename' || action === 'delete') {
    requireThat(stored, 'unknown_book')
    return commit(
      action === 'rename'
        ? { ...prior, name: req.name }
        : { ...prior, deleted: true, positions: [], stale: true },
      action
    )
  }
  if (action === 'apply') {
    requireThat(
      pending &&
        pending.frame.baseRevision === prior.revision &&
        pending.expires > Date.now() &&
        digest(pending.frame) === pending.digest,
      'stale'
    )
    receipt.proposalId = pending.id
    if (pending.undo) {
      return commit(undo(state, prior), 'undo', pending)
    }
  }
  const frame = portfolioFrame.parse('frame' in req ? req.frame : pending?.frame)
  requireThat(Buffer.byteLength(JSON.stringify(frame)) <= maxPortfolioFrameBytes, 'frame_too_large')
  const exact = state.checkpoint(id, frame.stream, frame.seq)
  if (exact) {
    requireThat(
      exact.digest === digest({ ...frame, book: exact.originalBook ?? id }),
      'sequence_conflict'
    )
    if ('marksOnly' in req && req.marksOnly) {
      requireThat(exact.receipt.revision === frame.baseRevision, 'holdings_changed')
    }
    return exact.receipt
  }
  if (action === 'propose') {
    const waiting = state.pending.find(
      (p) => p.frame.book === id && p.frame.stream === frame.stream && p.frame.seq === frame.seq
    )
    if (waiting) {
      requireThat(waiting.digest === digest(frame), 'sequence_conflict')
      return { ...receipt, cursor, proposalId: waiting.id }
    }
  }
  requireThat(frame.baseRevision === prior.revision, 'stale')
  const reason = resnapshotReason(prior, frame, state.latest(id, frame.stream))
  if (reason) {
    receipt.reason = reason
    receipt.currentRevision = prior.revision
    receipt.currentStream = prior.stream
    receipt.currentSeq = prior.seq
    receipt.expectedKind = 'snapshot'
    if (action === 'stream' && prior.revision) {
      state.stale(prior)
    }
    return save('resnapshot_required')
  }
  if (action === 'stream' && frame.kind === 'snapshot' && prior.positions.length) {
    requireThat(frame.holdings.length > 0, 'empty_snapshot_requires_explicit_removals')
  }
  const { draft, marksOnly } = preview(prior, frame)
  if ('marksOnly' in req && req.marksOnly) {
    requireThat(marksOnly, 'holdings_changed')
  }
  if (action === 'propose') {
    requireThat(state.pending.length < 128, 'too_many_pending')
    receipt.proposalId = draft.id
    state.stage(draft)
    save('proposed')
    return { ...receipt, proposal: draft }
  }
  if (pending) {
    requireThat(digest(draft.after) === digest(pending.after), 'stale')
  }
  return commit(
    {
      ...prior,
      positions: draft.after,
      observedUs: frame.observedUs,
      seq: frame.seq,
      stream: frame.stream,
      stale: false
    },
    marksOnly ? 'marks' : frame.kind,
    pending ?? draft
  )
}
