import { position } from '../../../shared/rpc-contract/loupist-params'
import { portfolioSchemas } from './codec'
import { readJson } from '../persisted-json'
import type Database from '../../sqlite/sync-database'
import type { Book, PortfolioCommit } from '../../../shared/loupist/portfolio'
import { requireThat } from '../contract'
import { digest } from './transaction'

import { portfolioScope } from './ledger'
import { previousBook } from './history'

export function migrateBooks(db: Database, approvedBookScopes: ReadonlySet<string>) {
  const marker = db
    .prepare("SELECT digest FROM imports WHERE family='portfolio' AND scope=?")
    .get(portfolioScope)
  if (marker) {
    requireThat(marker.digest === 'profile-v1', 'corrupt')
  } else {
    const rows = db
      .prepare(`SELECT scope,book FROM (SELECT scope,book FROM books UNION SELECT scope,book FROM proposals)
        ORDER BY book,scope=? DESC,scope`)
      .all(portfolioScope)
    requireThat(
      rows.every(
        (row) =>
          typeof row.scope === 'string' &&
          (row.scope === portfolioScope || approvedBookScopes.has(row.scope))
      ),
      'recovery_required'
    )
    const reserved = new Set(rows.map((row) => String(row.book)))
    const used = new Set<string>()
    for (const { scope, book } of rows) {
      requireThat(typeof scope === 'string' && typeof book === 'string', 'corrupt')
      let id = book
      if (used.has(id)) {
        let n = 2
        do {
          const suffix = `-${n++}`
          id = book.slice(0, 128 - suffix.length) + suffix
        } while (reserved.has(id))
        reserved.add(id)
        renameReferences(db, scope, book, id)
      }
      used.add(id)
      db.prepare(`UPDATE books SET scope=?, book=?, head=json_set(head,'$.book',?,'$.name',coalesce(json_extract(head,'$.name'),?),'$.mode',coalesce(json_extract(head,'$.mode'),'live'))
          WHERE scope=? AND book=?`).run(portfolioScope, id, id, book, scope, book)
      for (const table of ['positions', 'commits', 'streams']) {
        db.prepare(`UPDATE ${table} SET scope=?,book=? WHERE scope=? AND book=?`).run(
          portfolioScope,
          id,
          scope,
          book
        )
      }
    }
    db.prepare("UPDATE changes SET scope=?, version=cursor WHERE family='portfolio'").run(
      portfolioScope
    )
    db.prepare("INSERT INTO imports VALUES ('portfolio',?,'profile-v1')").run(portfolioScope)
  }
  for (const table of ['books', 'positions', 'commits', 'streams']) {
    requireThat(
      !db.prepare(`SELECT 1 FROM ${table} WHERE scope!=?`).get(portfolioScope),
      'recovery_required'
    )
    if (table !== 'books') {
      requireThat(
        !db
          .prepare(
            `SELECT 1 FROM ${table} LEFT JOIN books USING(scope,book) WHERE books.book IS NULL`
          )
          .get(),
        'corrupt'
      )
    }
  }
  for (const row of db.prepare('SELECT book,head FROM books').iterate()) {
    requireThat(typeof row.book === 'string' && typeof row.head === 'string', 'corrupt')
    normalizeHistory(db, row.book, row.head)
  }
}

function normalizeHistory(db: Database, name: string, raw: string) {
  const { beforeBook, legacyHead, legacyBefore } = portfolioSchemas()
  const head = readJson(legacyHead, raw)
  requireThat(head.book === name, 'corrupt')
  head.name ??= name
  head.mode ??= 'live'
  if (JSON.stringify(head) !== raw) {
    db.prepare('UPDATE books SET head=? WHERE scope=? AND book=?').run(
      JSON.stringify(head),
      portfolioScope,
      name
    )
  }
  const positions = db
    .prepare('SELECT body FROM positions WHERE scope=? AND book=? ORDER BY ordinal')
    .all(portfolioScope, name)
    .map((row) => readJson(position, row.body))
  let current: Book = { ...head, name: head.name, mode: head.mode, positions }
  const rows = db.prepare(
    'SELECT revision,request,before FROM commits WHERE scope=? AND book=? ORDER BY revision DESC'
  )
  for (const row of rows.iterate(portfolioScope, name)) {
    requireThat(current.revision === row.revision && typeof row.request === 'string', 'corrupt')
    const before = readJson(legacyBefore, row.before)
    before.name ??= before.book
    before.mode ??= 'live'
    before.book = name
    if (before.change) {
      before.change.name ??= current.name
      before.change.mode ??= current.mode
    }
    const previous = previousBook(name, beforeBook.parse(before), current)
    requireThat(previous.revision === current.revision - 1, 'corrupt')
    before.change ??= historicalChange(previous, current, row.request)
    requireThat(
      before.change.revision === current.revision && before.change.requestId === row.request,
      'corrupt'
    )
    before.change.book = name
    const encoded = JSON.stringify(before)
    if (encoded !== row.before) {
      db.prepare('UPDATE commits SET before=? WHERE scope=? AND book=? AND revision=?').run(
        encoded,
        portfolioScope,
        name,
        current.revision
      )
    }
    current = previous
  }
  requireThat(current.revision === 0, 'recovery_required')
}

function historicalChange(
  prior: Book,
  { positions, ...head }: Book,
  requestId: string
): PortfolioCommit {
  const old = new Map(prior.positions.map((row) => [row.positionId, row]))
  let upserts = 0
  for (const row of positions) {
    if (JSON.stringify(old.get(row.positionId)) !== JSON.stringify(row)) {
      upserts++
    }
    old.delete(row.positionId)
  }
  return { ...head, action: 'legacy', requestId, upserts, removed: old.size }
}

function renameReferences(db: Database, scope: string, book: string, id: string) {
  db.prepare(
    `UPDATE receipts SET body=json_set(body,'$.objectRef',?) WHERE scope=? AND json_extract(body,'$.objectRef')=?`
  ).run(id, scope, book)
  db.prepare(`UPDATE streams SET body=json_set(body,'$.objectRef',?,'$.originalBook',?)
    WHERE scope=? AND book=?`).run(id, book, scope, book)
  for (const row of db
    .prepare('SELECT workspace,id,body FROM proposals WHERE scope=? AND book=?')
    .all(scope, book)) {
    const proposal = readJson(portfolioSchemas().proposal, row.body)
    requireThat(
      proposal.digest === digest(proposal.frame) && proposal.frame.book === book,
      'corrupt'
    )
    proposal.frame.book = id
    proposal.digest = digest(proposal.frame)
    db.prepare('UPDATE proposals SET book=?,body=? WHERE scope=? AND workspace=? AND id=?').run(
      id,
      JSON.stringify(proposal),
      scope,
      row.workspace,
      row.id
    )
  }
}
