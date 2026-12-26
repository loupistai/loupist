import { position } from '../../../shared/rpc-contract/loupist-params'
import { portfolioSchemas } from './codec'
import { readJson } from '../persisted-json'
import type Database from '../../sqlite/sync-database'
import type {
  Book,
  Proposal,
  PortfolioReceipt,
  PortfolioCommit
} from '../../../shared/loupist/portfolio'
import { requireThat } from '../contract'
import { addsPosition, describe, inverse, previousBook } from './history'
import type { BooksOperation, BooksResult } from '../storage/protocol'
import { transact } from './transaction'

export const portfolioScope = 'profile'
const scope = portfolioScope

export const ledgerSchema = {
  books:
    'CREATE TABLE books(scope TEXT, book TEXT, head TEXT NOT NULL, PRIMARY KEY(scope,book)) STRICT',
  positions:
    'CREATE TABLE positions(scope TEXT, book TEXT, position TEXT, ordinal INTEGER NOT NULL, body TEXT NOT NULL, PRIMARY KEY(scope,book,position)) STRICT',
  proposals:
    'CREATE TABLE proposals(scope TEXT, workspace TEXT, id TEXT, book TEXT NOT NULL, expires INTEGER NOT NULL, body TEXT NOT NULL, PRIMARY KEY(scope,workspace,id)) STRICT',
  commits:
    'CREATE TABLE commits(scope TEXT, book TEXT, revision INTEGER, before TEXT NOT NULL, request TEXT NOT NULL, PRIMARY KEY(scope,book,revision)) STRICT',
  receipts:
    'CREATE TABLE receipts(scope TEXT, workspace TEXT, request TEXT, digest TEXT NOT NULL, body TEXT NOT NULL, PRIMARY KEY(scope,workspace,request)) STRICT',
  streams:
    'CREATE TABLE streams(scope TEXT, book TEXT, stream TEXT, seq INTEGER, digest TEXT NOT NULL, body TEXT NOT NULL, PRIMARY KEY(scope,book,stream,seq)) STRICT',
  portfolio_changes: 'CREATE INDEX portfolio_changes ON changes(family,scope,version)'
}
function record(row: Record<string, unknown> | undefined) {
  if (!row) {
    return
  }
  const { originalBook, ...receipt } = readJson(portfolioSchemas().savedReceipt, row.body)
  return { digest: row.digest, receipt, originalBook }
}

function ledger(
  db: Database,
  project: string,
  workspace: string,
  effect: Omit<BooksResult, 'result'>
) {
  const latest = db
    .prepare("SELECT max(version) AS n FROM changes WHERE family='portfolio' AND scope=?")
    .get(scope)
  const cursor = Number(latest?.n ?? 0)
  const proposals = db
    .prepare(
      'SELECT body FROM proposals WHERE scope=? AND workspace=? AND expires>? ORDER BY rowid'
    )
    .all(project, workspace, Date.now())
    .map((row) => readJson(portfolioSchemas().proposal, row.body))
  const update = db.prepare('INSERT OR REPLACE INTO books VALUES (?,?,?)')
  function saveHead(book: Book) {
    const { positions, ...head } = book
    update.run(scope, book.book, JSON.stringify(head))
    return positions
  }
  function previous(name: string, revision: number, current?: Book) {
    const row = db
      .prepare('SELECT before FROM commits WHERE scope=? AND book=? AND revision=?')
      .get(scope, name, revision)
    if (!row) {
      return
    }
    return previousBook(name, readJson(portfolioSchemas().beforeBook, row.before), current)
  }
  // Freeze an active inverse delta before marks change the live rows it depends on.
  function preserveHistory(prior: Book) {
    const revision = prior.undoRevision ?? prior.revision
    const row = db
      .prepare(`SELECT before FROM commits WHERE scope=? AND book=? AND revision=?
        AND json_type(before,'$.delta') IS NOT NULL`)
      .get(scope, prior.book, revision)
    if (!row) {
      return
    }
    const stored = readJson(portfolioSchemas().beforeBook, row.before)
    const before = previousBook(prior.book, stored, prior)
    const { change } = stored
    requireThat(change, 'corrupt')
    db.prepare('UPDATE commits SET before=? WHERE scope=? AND book=? AND revision=?').run(
      JSON.stringify({ ...before, change }),
      scope,
      prior.book,
      revision
    )
  }
  function books(name?: string) {
    const heads = name
      ? db.prepare('SELECT book,head FROM books WHERE scope=? AND book=?').all(scope, name)
      : db.prepare('SELECT book,head FROM books WHERE scope=? ORDER BY book').all(scope)
    const books = new Map<string, Book>()
    for (const { book: name, head } of heads) {
      const book: Book = { ...readJson(portfolioSchemas().bookHead, head), positions: [] }
      requireThat(book.book === name, 'corrupt')
      books.set(book.book, book)
    }
    const rows = name
      ? db
          .prepare(
            'SELECT book,position,body FROM positions WHERE scope=? AND book=? ORDER BY ordinal'
          )
          .iterate(scope, name)
      : db
          .prepare('SELECT book,position,body FROM positions WHERE scope=? ORDER BY book,ordinal')
          .iterate(scope)
    for (const { book, position: id, body } of rows) {
      const target = books.get(String(book))
      const row = readJson(position, body)
      requireThat(target && row.positionId === id, 'corrupt')
      target.positions.push(row)
    }
    return [...books.values()]
  }
  return {
    cursor,
    pending: proposals.filter((p) => !p.supersededBy),
    superseded: proposals.filter((p) => p.supersededBy),
    books,
    history(name: string, beforeRevision = Number.MAX_SAFE_INTEGER, limit = 50) {
      const rows = db
        .prepare(`SELECT json_extract(before,'$.change') AS metadata FROM commits
         WHERE scope=? AND book=? AND revision<? ORDER BY revision DESC LIMIT ?`)
        .all(scope, name, beforeRevision, limit)
      return rows.map((row) => readJson(portfolioSchemas().commit, row.metadata))
    },
    receipt(id: string) {
      const saved = record(
        db
          .prepare('SELECT digest,body FROM receipts WHERE scope=? AND workspace=? AND request=?')
          .get(project, workspace, id)
      )
      if (saved?.receipt.status === 'proposed') {
        const proposal = proposals.find((p) => p.id === saved.receipt.proposalId)
        saved.receipt.proposalStatus = proposal?.supersededBy
          ? 'superseded'
          : proposal
            ? 'pending'
            : 'closed'
      }
      return saved && { hash: saved.digest, receipt: saved.receipt }
    },
    save(hash: string, receipt: PortfolioReceipt) {
      db.prepare('INSERT INTO receipts VALUES(?,?,?,?,?)').run(
        project,
        workspace,
        receipt.requestId,
        hash,
        JSON.stringify(receipt)
      )
      db.prepare("INSERT INTO changes(family,scope,version) VALUES ('portfolio',?,?)").run(
        scope,
        receipt.cursor
      )
      db.prepare('DELETE FROM proposals WHERE expires<=?').run(Date.now())
      effect.change = receipt
    },
    previous,
    checkpoint(name: string, stream: string, seq: number) {
      return record(
        db
          .prepare(
            'SELECT digest,body FROM streams WHERE scope=? AND book=? AND stream=? AND seq=?'
          )
          .get(scope, name, stream, seq)
      )
    },
    latest(name: string, stream: string) {
      const row = db
        .prepare(
          'SELECT seq FROM streams WHERE scope=? AND book=? AND stream=? ORDER BY seq DESC LIMIT 1'
        )
        .get(scope, name, stream)
      return row && Number(row.seq)
    },
    stale(prior: Book) {
      saveHead({ ...prior, stale: true })
    },
    stage(draft: Proposal) {
      db.prepare('INSERT INTO proposals VALUES(?,?,?,?,?,?)').run(
        project,
        workspace,
        draft.id,
        draft.frame.book,
        draft.expires,
        JSON.stringify(draft)
      )
    },
    discard(id: string) {
      db.prepare('DELETE FROM proposals WHERE scope=? AND workspace=? AND id=?').run(
        project,
        workspace,
        id
      )
    },
    commit(
      book: Book,
      prior: Book,
      action: PortfolioCommit['action'] | 'marks',
      receipt: PortfolioReceipt,
      draft?: Proposal
    ) {
      const name = book.book
      if (!book.deleted && (prior.deleted || !prior.revision)) {
        requireThat(
          Number(
            db
              .prepare(
                "SELECT count(*) AS n FROM books WHERE scope=? AND json_extract(head,'$.deleted') IS NOT TRUE"
              )
              .get(scope)?.n
          ) < 32,
          'book_limit'
        )
      }
      const positions = saveHead(book)
      const frame = draft?.frame
      const replaceAll =
        action !== 'marks' && frame?.kind !== 'delta' && positions !== prior.positions
      if (frame?.kind === 'delta') {
        const remove = db.prepare('DELETE FROM positions WHERE scope=? AND book=? AND position=?')
        for (const position of frame.removed) {
          remove.run(scope, name, position)
        }
      } else if (replaceAll) {
        db.prepare('DELETE FROM positions WHERE scope=? AND book=?').run(scope, name)
      }
      const insert = db.prepare('INSERT OR REPLACE INTO positions VALUES(?,?,?,?,?)')
      positions.forEach((row, i) => {
        if (replaceAll || row !== prior.positions[i]) {
          insert.run(scope, name, row.positionId, i, JSON.stringify(row))
        }
      })
      if (action === 'marks') {
        preserveHistory(prior)
      } else {
        db.prepare('INSERT INTO commits VALUES(?,?,?,?,?)').run(
          scope,
          name,
          book.revision,
          JSON.stringify({
            ...inverse(prior, frame),
            change: describe(prior, book, action, receipt.requestId)
          }),
          receipt.requestId
        )
      }
      if (receipt.proposalId) {
        db.prepare('DELETE FROM proposals WHERE scope=? AND workspace=? AND id=?').run(
          project,
          workspace,
          receipt.proposalId
        )
      }
      db.prepare(`UPDATE proposals SET body=json_set(body,'$.supersededBy',?,'$.reason','book_advanced')
         WHERE book=? AND json_extract(body,'$.supersededBy') IS NULL`).run(book.revision, name)
      if (draft && !draft.undo) {
        db.prepare('INSERT INTO streams VALUES(?,?,?,?,?,?)').run(
          scope,
          name,
          book.stream,
          book.seq,
          draft.digest,
          JSON.stringify(receipt)
        )
        if ((action === 'snapshot' || action === 'delta') && addsPosition(prior, book)) {
          effect.newPositionAt = Math.floor(book.observedUs / 1000)
        }
      }
    }
  }
}
export type Ledger = ReturnType<typeof ledger>
export function runBooks(
  db: Database,
  { scope, policy, request }: BooksOperation,
  check: () => void
): BooksResult {
  db.exec(['list', 'summary', 'history'].includes(request.action) ? 'BEGIN' : 'BEGIN IMMEDIATE')
  try {
    const effect: Omit<BooksResult, 'result'> = { change: undefined }
    const state = ledger(db, scope, policy.workspace ?? scope, effect)
    const result = transact(state, request)
    check()
    db.exec('COMMIT')
    return request.action === 'stream' ? { result, ...effect } : { result, change: effect.change }
  } finally {
    if (db.isTransaction) {
      db.exec('ROLLBACK')
    }
  }
}
