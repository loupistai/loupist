import type { DatabaseSync } from 'node:sqlite'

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
  for (const row of matchFts(db, table, [term])) {
    scores.set(String(row.id), Number(row.score))
  }
  return scores
}

const quote = (term: string) => `"${term.replaceAll('"', '""')}"`

function matchFts(db: DatabaseSync, table: string, terms: string[]) {
  return db
    .prepare(
      `SELECT rowid, id, bm25(${table}, 0.0, 10.0, 5.0, 1.0) AS score FROM ${table} WHERE ${table} MATCH ? ORDER BY score, id`
    )
    .iterate(terms.map(quote).join(' OR '))
}

const segmenter = new Intl.Segmenter('und', { granularity: 'word' })

function sample(terms: Set<string>, count: number) {
  const all = [...terms]
  return all.length <= count
    ? all
    : Array.from({ length: count }, (_, i) => all[Math.round((i * (all.length - 1)) / (count - 1))])
}

const numericRun = /\p{Nd}{3,}/gu

function promptTerms(query: string) {
  const words = new Set<string>()
  const short = new Set<string>()
  const adjacent = new Set<string>()
  let previous = ''
  for (const { segment, isWordLike } of segmenter.segment(query)) {
    if (!isWordLike) {
      if (segment.trim()) {
        previous = ''
      }
      continue
    }
    const length = Array.from(segment).length
    if (length >= 3) {
      if (previous) {
        adjacent.add(`${previous} ${segment}`)
      }
      words.add(segment)
    } else if (length === 2) {
      short.add(segment)
    }
    previous = length >= 3 ? segment : ''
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
  // Also match a period or quantity written separately from its unit.
  const numbers = new Set(query.match(numericRun))
  for (const number of numbers) {
    words.add(number)
  }
  // Trigram FTS cannot match pairs. Bound scans independently of prompt length.
  return {
    words: sample(words, 128),
    short: sample(short, 6),
    adjacent: sample(adjacent, 24),
    numbers
  }
}

type PromptTerm = { word: string; n: number }

// Cap each term's vote so a rare word from the instructions cannot dominate a whole question.
function coverageWeight({ word, n }: PromptTerm, total: number) {
  const idf = Math.min(2, Math.log((total + 1) / (n + 0.5)))
  return idf * Math.min(1, Array.from(word).length / 5)
}

// A matching column heading and repeated numeric rows can carry evidence with little prose.
const numericRow = /\p{Nd}[\p{Nd}.,)%]{0,16}[ \t]+[^\p{Nd}\n]{0,5}\p{Nd}[^\n]*/gu

function tableEvidence(body: string) {
  const rows = body.match(numericRow)?.length ?? 0
  return rows < 3 ? 0 : Math.min(6, Math.sqrt(rows))
}

function promptBonus(
  row: Record<string, unknown>,
  weights: Map<string, number>,
  phrases: string[],
  numbers: Set<string>
) {
  const title = String(row.title)
  const meta = String(row.meta)
  const body = String(row.body)
  const heading = body.slice(0, 256)
  let bonus = 0
  let lexical = false
  for (const [word, weight] of weights) {
    if (title.includes(word)) {
      bonus += 2 * weight
    } else if (meta.includes(word)) {
      bonus += 1.5 * weight
    } else if (body.includes(word)) {
      bonus += weight
    } else {
      continue
    }
    lexical ||= !numbers.has(word)
  }
  for (const phrase of phrases) {
    if (title.includes(phrase) || meta.includes(phrase) || heading.includes(phrase)) {
      bonus += 4
    } else if (body.includes(phrase)) {
      bonus += 2
    }
  }
  if (lexical && heading.match(numericRun)?.some((value) => numbers.has(value))) {
    bonus += tableEvidence(body)
  }
  return bonus
}

function rankPrompt(
  db: DatabaseSync,
  table: string,
  terms: PromptTerm[],
  total: number,
  { adjacent, numbers }: ReturnType<typeof promptTerms>
) {
  const scores = new Map<string, number>()
  if (!terms.length) {
    return scores
  }
  const words = terms.map((term) => term.word)
  // Without a numeric anchor, keep whole-document scoring for evidence deep in long notes.
  if (!numbers.size) {
    const phrases = adjacent.filter((phrase) =>
      phrase.split(' ').every((word) => words.includes(word))
    )
    for (const row of matchFts(db, table, [...words, ...phrases])) {
      scores.set(String(row.id), Number(row.score))
    }
    return scores
  }
  const head: number[] = []
  for (const row of matchFts(db, table, words)) {
    // Preserve BM25 order but compress its range before adding coverage and proximity.
    scores.set(String(row.id), -Math.log1p(-Number(row.score)))
    if (head.length < 64) {
      head.push(Number(row.rowid))
    }
  }
  const weights = new Map(terms.map((term) => [term.word, coverageWeight(term, total)]))
  const phrases = adjacent.filter((phrase) => phrase.split(' ').some((word) => weights.has(word)))
  // Read bounded prefixes from the same visibility index as the lexical candidates.
  const rows = db
    .prepare(`SELECT id,title,substr(metadata,1,2048) AS meta,substr(content,1,2048) AS body
      FROM ${table} WHERE rowid IN (SELECT value FROM json_each(?))`)
    .iterate(JSON.stringify(head))
  for (const row of rows) {
    const id = String(row.id)
    scores.set(id, (scores.get(id) ?? 0) - promptBonus(row, weights, phrases, numbers))
  }
  return scores
}

function matchPrompt(db: DatabaseSync, table: string, query: string) {
  const prompt = promptTerms(query)
  const total = Number(db.prepare(`SELECT count(*) AS n FROM ${table}`).get()?.n)
  const count = db.prepare(`SELECT count(*) AS n FROM ${table} WHERE ${table} MATCH ?`)
  const scan = db.prepare(
    `SELECT count(*) AS n FROM ${table}
     WHERE instr(title,$term) OR instr(metadata,$term) OR instr(content,$term)`
  )
  const matches = [
    ...prompt.words.map((word) => ({ word, n: Number(count.get(quote(word))?.n), pair: false })),
    ...prompt.short.map((word) => ({ word, n: Number(scan.get({ $term: word })?.n), pair: true }))
  ]
    .filter(({ n }) => n > 0)
    .sort((a, b) => a.n - b.n)
  // BM25 floors terms present in at least half the pages. Keep them if nothing rarer matched.
  const rare = matches.filter(({ n }) => n * 2 < total)
  const best = (rare.length ? rare : matches).slice(0, 24)
  const terms = best.filter(({ pair }) => !pair)
  const scores = rankPrompt(db, table, terms, total, prompt)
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

export function searchIndex(db: DatabaseSync, query: string, includePrivate: boolean): string[] {
  const term = query.replaceAll('\0', '').trim()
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
