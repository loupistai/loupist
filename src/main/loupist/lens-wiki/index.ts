import { issuerIndexVersion, issuerNames } from '../asset-cache/issuers'
import { lensListLimit, type LensRequest } from '../../../shared/loupist/lens-request'
import { requireThat } from '../contract'
import type { DatabaseSync } from 'node:sqlite'
import type { CitationSnapshot, LensPage, LensSuggestion } from '../../../shared/loupist/lens-page'
import { digest } from './files'
import { citationForPage, citationRefs } from './guards'
import { omitUserSections } from './markdown'
import type { LensLibrary } from './store'

export const linkKey = (text: string) => text.normalize('NFKC').trim().toLowerCase()

function starterAliases(terms: (string | undefined)[]): string[] {
  const expanded = new Set<string>()
  for (const raw of terms) {
    if (!raw) {
      continue
    }
    const matches = issuerNames(raw)
    if (matches) {
      for (const alias of matches) {
        expanded.add(alias)
      }
    }
  }
  return [...expanded]
}

function indexDelta(
  db: DatabaseSync,
  active: LensPage[],
  sources: Map<string, CitationSnapshot>,
  includePrivate: boolean
) {
  const previous = new Map(
    db
      .prepare('SELECT id, fingerprint FROM wiki_index')
      .all()
      .map((row) => [String(row.id), String(row.fingerprint)])
  )
  // Older builds replace v1 on rebuild. Never trust our per-page rows after a downgrade.
  const version = `v6:${issuerIndexVersion()}:${includePrivate}`
  const reset = previous.get('v1') !== version
  previous.delete('v1')
  let relink = reset
  const changed = new Map<string, string>()
  const sourceHashes = new Map<string, string>()
  for (const { updatedAt: _at, updatedBy: _by, revision: _revision, ...page } of active) {
    const old = previous.get(page.id)
    previous.delete(page.id)
    const names = digest(JSON.stringify([page.title, page.aliases, page.restricted]))
    if (!old?.startsWith(names)) {
      relink = true
    }
    const evidence = citationRefs(page.body).map((id) => {
      const item = sources.get(id)
      if (item && !sourceHashes.has(id)) {
        sourceHashes.set(id, digest(JSON.stringify(item)))
      }
      return sourceHashes.get(id)
    })
    const fingerprint = `${names}:${digest(JSON.stringify([page, evidence]))}`
    if (reset || old !== fingerprint) {
      changed.set(page.id, fingerprint)
    }
  }
  return {
    version,
    reset,
    changed,
    relink: relink || previous.size > 0,
    removed: JSON.stringify([...previous.keys(), ...changed.keys()])
  }
}

export function ensureIndex(
  db: DatabaseSync,
  { pages, citations }: Pick<LensLibrary, 'pages' | 'citations'>,
  includePrivate = true
) {
  db.exec('CREATE TABLE IF NOT EXISTS wiki_index (id TEXT PRIMARY KEY, fingerprint TEXT)')
  const active = pages.filter((p) => !p.archived && (includePrivate || !p.restricted))
  const sources = new Map(citations.map((item) => [item.id, item]))
  const { reset, version, changed, removed, relink } = indexDelta(
    db,
    active,
    sources,
    includePrivate
  )
  if (!relink && !changed.size) {
    return false
  }
  if (reset) {
    db.exec('DELETE FROM wiki_index')
  } else {
    db.prepare('DELETE FROM wiki_index WHERE id IN (SELECT value FROM json_each(?))').run(removed)
  }
  db.exec(
    'CREATE TABLE IF NOT EXISTS backlinks (source TEXT,target TEXT,private INTEGER, PRIMARY KEY(source,target,private))'
  )
  if (relink) {
    db.exec('DELETE FROM backlinks')
  } else {
    db.prepare('DELETE FROM backlinks WHERE source IN (SELECT value FROM json_each(?))').run(
      removed
    )
  }
  const link = db.prepare('INSERT OR IGNORE INTO backlinks VALUES(?,?,?)')
  for (const local of includePrivate ? [false, true] : [false]) {
    const table = local ? 'local_pages_v2' : 'public_pages_v2'
    if (reset) {
      db.exec(
        `CREATE VIRTUAL TABLE IF NOT EXISTS ${table} USING fts5(id UNINDEXED, title, metadata, content, tokenize='trigram');DELETE FROM ${table}`
      )
    } else {
      db.prepare(`DELETE FROM ${table} WHERE id IN (SELECT value FROM json_each(?))`).run(removed)
    }
    const insert = db.prepare(`INSERT INTO ${table} VALUES(?,?,?,?)`)
    const visible = active.filter((page) => local || !page.restricted)
    let targetsByName: ReturnType<typeof linkTitles> | undefined
    for (const page of visible) {
      const update = changed.has(page.id)
      if (!update && !relink) {
        continue
      }
      const body = local ? page.body : omitUserSections(page.body)
      if (update) {
        insert.run(...indexedFields(page, body, sources))
      }
      for (const match of body.matchAll(/\[\[([^\]#|\n]{1,512})(?:[#|][^\]\n]*)?\]\]/g)) {
        targetsByName ??= linkTitles(visible)
        const targets = targetsByName.get(linkKey(match[1]))
        if (targets?.size === 1) {
          link.run(page.id, [...targets][0], Number(local))
        }
      }
    }
  }
  const save = db.prepare('INSERT OR REPLACE INTO wiki_index VALUES (?,?)')
  for (const [id, fingerprint] of changed) {
    save.run(id, fingerprint)
  }
  if (reset) {
    save.run('v1', version)
  }
  return true
}

export function linkTitles(visible: LensPage[]) {
  const titles = new Map<string, Set<string>>()
  for (const page of visible) {
    for (const title of [
      page.id,
      page.title,
      ...page.aliases,
      ...starterAliases([page.title, ...page.aliases])
    ]) {
      const ids = titles.get(linkKey(title)) ?? new Set()
      ids.add(page.id)
      titles.set(linkKey(title), ids)
    }
  }
  return titles
}

function indexedFields(page: LensPage, body: string, sources: Map<string, CitationSnapshot>) {
  const evidence = citationRefs(body).flatMap((id) => {
    const item = sources.get(id)
    return item && citationForPage(item, page.id) ? [item.title, item.publisher, item.quote] : []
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
  // Expand starter cross-lingual aliases only for the page's own subject/entities, not peers.
  const ownAliases = starterAliases([
    page.title,
    ...page.aliases,
    ...page.entities.flatMap((ref) => [
      ref.name,
      ...(ref.aliases ?? []),
      ref.identifiers?.listing?.ticker
    ])
  ])
  return [
    page.id,
    linkKey(page.title),
    linkKey([page.id, ...page.aliases, ...page.tags, ...names, ...ownAliases].join('\n')),
    linkKey([body, ...evidence].join('\n'))
  ]
}

function matchTerm(db: DatabaseSync, table: string, term: string): Map<string, number> {
  const scores = new Map<string, number>()
  if (Array.from(term).length < 3) {
    // unicode61 alone loses substrings inside unspaced CJK. Boost whole titles and metadata values first.
    const rows = db
      .prepare(
        `SELECT id, instr(title,$term) AS t, instr(metadata,$term) AS m, instr(content,$term) AS c,
           CASE WHEN title=$term THEN -20
                WHEN instr(char(10)||metadata||char(10), char(10)||$term||char(10)) THEN -15
                WHEN instr(title,$term) THEN -10 WHEN instr(metadata,$term) THEN -5 ELSE -1 END AS weight
         FROM ${table} WHERE t OR m OR c
         ORDER BY weight, CASE WHEN t THEN t WHEN m THEN m ELSE c END, id`
      )
      .all({ $term: term })
    rows.forEach((row, idx) => {
      scores.set(String(row.id), Number(row.weight) + idx * 0.0001)
    })
    return scores
  }
  const rows = db
    .prepare(
      `SELECT id, bm25(${table}, 0.0, 10.0, 5.0, 1.0) AS score FROM ${table} WHERE ${table} MATCH ? ORDER BY score, id`
    )
    .all(`"${term.replaceAll('"', '""')}"`)
  for (const row of rows) {
    scores.set(String(row.id), Number(row.score))
  }
  return scores
}

export function searchPages(db: DatabaseSync, query: string, includePrivate = false): string[] {
  const table = includePrivate ? 'local_pages_v2' : 'public_pages_v2'
  const term = linkKey(query)
  if (!term) {
    return []
  }
  const phrase = matchTerm(db, table, term)
  const words = [...new Set(term.split(/\s+/).filter(Boolean))]
  if (words.length <= 1 || words.length > 8) {
    return [...phrase.keys()]
  }
  const perWord = words.map((word) => matchTerm(db, table, word))
  const combined = new Map<string, { count: number; score: number }>()
  for (const hits of perWord) {
    for (const [id, score] of hits) {
      const current = combined.get(id) ?? { count: 0, score: 0 }
      current.count += 1
      current.score += score
      combined.set(id, current)
    }
  }
  const ranked = (entries: [string, { count: number; score: number }][]) =>
    entries
      .sort(
        (a, b) => b[1].count - a[1].count || a[1].score - b[1].score || a[0].localeCompare(b[0])
      )
      .map(([id]) => id)
  const ordered = [...phrase.keys()]
  const seen = new Set(ordered)
  const allTerms = ranked(
    [...combined.entries()].filter(([id, meta]) => meta.count === words.length && !seen.has(id))
  )
  ordered.push(...allTerms)
  if (ordered.length > 0) {
    return ordered
  }
  return ranked([...combined.entries()])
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
  const { action, limit = lensListLimit } = request
  const desktop = !!suggestions
  let rows = active
  if (action === 'search') {
    requireThat(request.query, 'invalid')
    const index = new Map(active.map((p) => [p.id, p]))
    const matches = searchPages(db, request.query, desktop)
    rows = matches.flatMap((id) => index.get(id) ?? [])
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
