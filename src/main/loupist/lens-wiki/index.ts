import type { LensRequest } from '../../../shared/loupist/lens-request'
import { requireThat } from '../contract'
import type { DatabaseSync } from 'node:sqlite'
import type { LensPage, LensSuggestion } from '../../../shared/loupist/lens-page'
import { digest } from './files'
import { citationRefs } from './guards'
import { omitUserSections } from './markdown'
import type { LensLibrary } from './store'

const key = (text: string) => text.normalize('NFKC').trim().toLowerCase()

export function ensureIndex(
  db: DatabaseSync,
  { pages, citations }: Pick<LensLibrary, 'pages' | 'citations'>,
  citationText = `${JSON.stringify(citations)}\n`
) {
  db.exec('CREATE TABLE IF NOT EXISTS wiki_index (id TEXT PRIMARY KEY, fingerprint TEXT)')
  const fingerprint = `v2:${digest(JSON.stringify(pages))}:${digest(citationText)}`
  if (
    db.prepare("SELECT fingerprint FROM wiki_index WHERE id='v1'").get()?.fingerprint ===
    fingerprint
  ) {
    return
  }
  rebuildIndex(db, { pages, citations }, true)
  db.prepare("INSERT OR REPLACE INTO wiki_index VALUES ('v1',?)").run(fingerprint)
}

export function rebuildIndex(
  db: DatabaseSync,
  { pages, citations }: Pick<LensLibrary, 'pages' | 'citations'>,
  includePrivate = false
) {
  db.exec(
    'CREATE TABLE IF NOT EXISTS backlinks (source TEXT,target TEXT,private INTEGER, PRIMARY KEY(source,target,private));DELETE FROM backlinks'
  )
  const link = db.prepare('INSERT OR IGNORE INTO backlinks VALUES(?,?,?)')
  const sources = new Map(citations.map((item) => [item.id, item]))
  for (const local of includePrivate ? [false, true] : [false]) {
    const table = local ? 'local_pages' : 'public_pages'
    db.exec(
      `CREATE VIRTUAL TABLE IF NOT EXISTS ${
        table
      } USING fts5(id UNINDEXED, title, content, tokenize='trigram');DELETE FROM ${table}`
    )
    const insert = db.prepare(`INSERT INTO ${table} VALUES(?,?,?)`)
    const titles = new Map<string, Set<string>>()
    const visible = pages.filter((page) => !page.archived && (local || !page.restricted))
    for (const page of visible) {
      for (const title of [page.id, page.title, ...page.aliases]) {
        const ids = titles.get(key(title)) ?? new Set()
        ids.add(page.id)
        titles.set(key(title), ids)
      }
    }
    for (const page of visible) {
      const body = local ? page.body : omitUserSections(page.body)
      const evidence = citationRefs(body).flatMap((id) => {
        const item = sources.get(id)
        return item?.pageIds.includes(page.id) ? [item.title, item.publisher, item.quote] : []
      })
      const names = [...page.entities, ...page.peers].flatMap((ref) => [
        ref.key,
        ref.name,
        ...(ref.aliases ?? []),
        ref.identifiers?.listing?.ticker,
        ref.identifiers?.instrument?.symbol,
        ref.identifiers?.figi?.value,
        ref.identifiers?.isin,
        ref.identifiers?.lei
      ])
      insert.run(
        page.id,
        key(page.title),
        key([page.id, ...page.aliases, ...page.tags, ...names, body, ...evidence].join('\n'))
      )
      for (const match of body.matchAll(/\[\[([^\]#|\n]{1,512})(?:[#|][^\]\n]*)?\]\]/g)) {
        const targets = titles.get(key(match[1]))
        if (targets?.size === 1) {
          link.run(page.id, [...targets][0], Number(local))
        }
      }
    }
  }
}

export function searchPages(db: DatabaseSync, query: string, includePrivate = false): string[] {
  const table = includePrivate ? 'local_pages' : 'public_pages'
  const term = key(query)
  if (!term) {
    return []
  }
  const rows =
    Array.from(term).length < 3
      ? db
          .prepare(`SELECT id FROM ${table} WHERE instr(title,?) OR instr(content,?) ORDER BY id`)
          .all(term, term)
      : db
          .prepare(`SELECT id FROM ${table} WHERE ${table} MATCH ? ORDER BY rank,id`)
          .all(`"${term.replaceAll('"', '""')}"`)
  return rows.map((row) => String(row.id))
}

export function backlinks(db: DatabaseSync, id: string, includePrivate = false): string[] {
  return db
    .prepare('SELECT source FROM backlinks WHERE target=? AND private=? ORDER BY source')
    .all(id, Number(includePrivate))
    .map((row) => String(row.source))
}

export function listPages(
  db: DatabaseSync,
  request: LensRequest,
  active: LensPage[],
  head: LensPage | undefined,
  suggestions?: LensSuggestion[]
) {
  const { action, limit = 50 } = request
  const desktop = !!suggestions
  let rows = active
  if (action === 'search') {
    requireThat(request.query, 'invalid')
    const index = new Map(active.map((p) => [p.id, p]))
    let matches = searchPages(db, request.query, desktop)
    if (!matches.length && request.input?.matchWords === true) {
      const words = [...new Set(key(request.query).split(/\s+/))]
      if (words.length > 1 && words.length <= 8) {
        const parts = words.map((word) => searchPages(db, word, desktop))
        const remaining = parts.slice(1).map((ids) => new Set(ids))
        matches = parts[0].filter((id) => remaining.every((part) => part.has(id)))
      }
    }
    rows = matches.flatMap((key) => index.get(key) ?? [])
  }
  if (action === 'backlinks') {
    requireThat(head, 'page_not_found')
    const ids = new Set(backlinks(db, head.id, desktop))
    rows = rows.filter((p) => ids.has(p.id))
  }
  const proposed = desktop ? new Set(suggestions.map((s) => s.pageId)) : undefined
  return rows
    .filter(
      (p) =>
        (!request.kind || p.kind === request.kind) && (!request.tag || p.tags.includes(request.tag))
    )
    .slice(request.offset ?? 0, (request.offset ?? 0) + limit)
    .map(({ id, kind, title, revision, tags, aliases, updatedAt }) => ({
      id,
      kind,
      title,
      revision,
      tags,
      ...(desktop && { aliases, suggested: proposed?.has(id) }),
      updatedAt
    }))
}
