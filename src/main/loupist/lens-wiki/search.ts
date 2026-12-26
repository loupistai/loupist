import type { DatabaseSync } from 'node:sqlite'

function matchTerm(db: DatabaseSync, table: string, term: string): Map<string, number> {
  if (Array.from(term).length < 3) {
    const scores = new Map<string, number>()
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
  return matchFts(db, table, [term])
}

const quote = (term: string) => `"${term.replaceAll('"', '""')}"`

function matchFts(db: DatabaseSync, table: string, terms: string[]) {
  const scores = new Map<string, number>()
  const rows = db
    .prepare(
      `SELECT id, bm25(${table}, 0.0, 10.0, 5.0, 1.0) AS score FROM ${table} WHERE ${table} MATCH ? ORDER BY score, id`
    )
    .iterate(terms.map(quote).join(' OR '))
  for (const row of rows) {
    scores.set(String(row.id), Number(row.score))
  }
  return scores
}

const segmenter = new Intl.Segmenter('und', { granularity: 'word' })

function sample(terms: Set<string>, count: number) {
  const all = [...terms]
  return all.length <= count
    ? all
    : Array.from({ length: count }, (_, i) => all[Math.round((i * (all.length - 1)) / (count - 1))])
}

function promptTerms(query: string) {
  const words = new Set<string>()
  const short = new Set<string>()
  for (const { segment, isWordLike } of segmenter.segment(query)) {
    if (!isWordLike) {
      continue
    }
    const length = Array.from(segment).length
    if (length >= 3) {
      words.add(segment)
    } else if (length === 2) {
      short.add(segment)
    }
  }
  // Keep substrings across word boundaries and suffixes in scripts without case.
  const grams = new Set<string>()
  for (const [run] of query.matchAll(/\p{Lo}{2,}/gu)) {
    const chars = Array.from(run)
    if (chars.length === 2) {
      short.add(run)
    }
    for (let i = 0; i + 2 < chars.length; i++) {
      grams.add(chars.slice(i, i + 3).join(''))
    }
  }
  for (const gram of sample(grams, 48)) {
    words.add(gram)
  }
  // Trigram FTS cannot match pairs. Bound scans independently of prompt length.
  return { words: sample(words, 128), short: sample(short, 6) }
}

function matchPrompt(db: DatabaseSync, table: string, query: string) {
  const { words, short } = promptTerms(query)
  const total = Number(db.prepare(`SELECT count(*) AS n FROM ${table}`).get()?.n)
  const count = db.prepare(`SELECT count(*) AS n FROM ${table} WHERE ${table} MATCH ?`)
  const scan = db.prepare(
    `SELECT count(*) AS n FROM ${table}
     WHERE instr(title,$term) OR instr(metadata,$term) OR instr(content,$term)`
  )
  const matches = [
    ...words.map((word) => ({ word, n: Number(count.get(quote(word))?.n), pair: false })),
    ...short.map((word) => ({ word, n: Number(scan.get({ $term: word })?.n), pair: true }))
  ]
    .filter(({ n }) => n > 0)
    .sort((a, b) => a.n - b.n)
  // BM25 floors terms present in at least half the pages. Keep them if nothing rarer matched.
  const rare = matches.filter(({ n }) => n * 2 < total)
  const best = (rare.length ? rare : matches).slice(0, 24)
  const terms = best.filter(({ pair }) => !pair).map(({ word }) => word)
  const scores = terms.length ? matchFts(db, table, terms) : new Map<string, number>()
  for (const { word, n, pair } of best) {
    if (!pair) {
      continue
    }
    const idf = Math.max(1e-6, Math.log((total - n + 0.5) / (n + 0.5)))
    for (const [id, weight] of matchTerm(db, table, word)) {
      scores.set(id, (scores.get(id) ?? 0) + (Math.min(-1, weight) * idf) / 10)
    }
  }
  return [...scores].sort(([a, x], [b, y]) => x - y || a.localeCompare(b)).map(([id]) => id)
}

export function searchIndex(db: DatabaseSync, term: string, includePrivate: boolean): string[] {
  const table = includePrivate ? 'local_pages_v2' : 'public_pages_v2'
  if (!term) {
    return []
  }
  const phrase = matchTerm(db, table, term)
  const parts = term.split(/\s+/)
  const words = [...new Set(parts)]
  const dense = /\p{Lo}{6,}/u.test(term)
  if (parts.length > 8 || words.length === 1) {
    const relax = parts.length > 8 || dense
    return relax && !phrase.size ? matchPrompt(db, table, term) : [...phrase.keys()]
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
  return dense ? matchPrompt(db, table, term) : ranked([...combined.entries()])
}
