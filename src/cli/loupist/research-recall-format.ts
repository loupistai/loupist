import { z } from 'zod'
import type { forecastPreview } from '../../shared/loupist/forecast-history'
import { split } from '../../shared/loupist/lens-sections'
import type { CitationSnapshot, EvolutionEntry, LensPage } from '../../shared/loupist/lens-page'
import { canonicalSourceUrl, worldSourceUrl } from '../../shared/loupist/public-source-url'

export type PageRef = Pick<LensPage, 'id' | 'title' | 'revision'>
export type Source = Pick<
  CitationSnapshot,
  'title' | 'url' | 'publisher' | 'publishedAt' | 'sourceType'
> & {
  quotes: { ref: number; quote: string; citationId?: string }[]
}
export type Excerpt = PageRef & {
  aliases?: LensPage['aliases']
  tags?: LensPage['tags']
  entities?: LensPage['entities']
  peers?: LensPage['peers']
  body: string
  sources?: Source[]
  recentViews?: Pick<EvolutionEntry, 'recordedAt' | 'revision' | 'summary'>[]
  forecasts?: ReturnType<typeof forecastPreview>
  truncated: boolean
}

const normTerm = (text: string) => text.normalize('NFKC').trim().toLowerCase()

export function briefBody(text: string) {
  let body = ''
  for (const section of split(text).slice(-6).toReversed()) {
    const passage = section.text.replace(/\[\^[a-zA-Z0-9_-]{1,96}\]/g, '')
    if (body.length + passage.length > 1024) {
      return body || `${passage.slice(0, 1024).toWellFormed()}…`
    }
    body = passage + body
  }
  return body
}

export function excerptBody(text: string, limit = 4096) {
  if (text.length <= limit) {
    return text.toWellFormed()
  }
  const sections = split(text)
  const headParts: string[] = []
  let headLength = 0
  let headEnd = 0
  for (let i = 0; i < sections.length; i++) {
    const part = sections[i].text
    if (headLength > 0 && headLength + part.length > 1800) {
      break
    }
    headParts.push(part)
    headLength += part.length
    headEnd = i + 1
    if (headLength >= 1800) {
      break
    }
  }
  let head = headParts.join('')
  if (head.length > 1800) {
    head = head.slice(0, 1800).toWellFormed()
  }
  const tailBudget = Math.max(800, limit - head.length - 160)
  const tailParts: string[] = []
  let tailLength = 0
  let tailStart = sections.length
  for (let i = sections.length - 1; i >= headEnd; i--) {
    const part = sections[i].text
    if (tailLength > 0 && tailLength + part.length > tailBudget) {
      break
    }
    tailParts.unshift(part)
    tailLength += part.length
    tailStart = i
    if (tailLength >= tailBudget) {
      break
    }
  }
  let tail = tailParts.join('')
  if (!tail) {
    tail = text.slice(-tailBudget).toWellFormed()
  } else if (tail.length > tailBudget) {
    tail = tail.slice(-tailBudget).toWellFormed()
  }
  const omitted = sections
    .slice(headEnd, tailStart)
    .map((section) => section.heading)
    .filter((heading): heading is string => !!heading?.trim())
  const marker = omitted.length
    ? `\n\n[… omitted sections: ${omitted.join(', ')} …]\n\n`
    : '\n\n[…]\n\n'
  return `${head.trimEnd()}${marker}${tail.trimStart()}`.toWellFormed()
}

export function mergeSourceMeta(existing: Source, incoming: Omit<Source, 'quotes'>): void {
  if (!existing.publisher && incoming.publisher) {
    existing.publisher = incoming.publisher
  }
  if (!existing.publishedAt && incoming.publishedAt) {
    existing.publishedAt = incoming.publishedAt
  }
  if (incoming.title.length > existing.title.length) {
    existing.title = incoming.title
  }
}

export function lensExpansionTerms(page: Excerpt, query: string): string[] {
  const excluded = normTerm(query)
  const candidates = [
    page.title,
    ...(page.aliases ?? []),
    ...(page.entities ?? []).flatMap((entity) => [
      entity.name,
      ...(entity.aliases ?? []),
      entity.identifiers?.listing?.ticker,
      entity.identifiers?.instrument?.symbol
    ])
  ]
  const seen = new Set<string>([excluded])
  const terms: string[] = []
  for (const raw of candidates) {
    const trimmed = raw?.trim()
    if (!trimmed) {
      continue
    }
    const key = normTerm(trimmed)
    if (!key || seen.has(key)) {
      continue
    }
    seen.add(key)
    terms.push(trimmed)
    if (terms.length >= 3) {
      break
    }
  }
  return terms
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

export function worldExpansionTerms(hits: string[], query: string): string[] {
  const excluded = normTerm(query)
  const seen = new Set<string>([excluded])
  const terms: string[] = []
  for (const data of hits) {
    const payload = /^<<<UNTRUSTED_WORLD_DATA>>>\n([^\n]+)\n<<<END_UNTRUSTED_WORLD_DATA>>>$/.exec(
      data
    )
    if (!payload) {
      continue
    }
    let parsed: unknown
    try {
      parsed = JSON.parse(payload[1])
    } catch {
      continue
    }
    if (!isRecord(parsed)) {
      continue
    }
    for (const field of ['from', 'subject', 'entity', 'ticker', 'to']) {
      const value = parsed[field]
      if (typeof value !== 'string') {
        continue
      }
      const trimmed = value.trim()
      if (!trimmed || /^\d+(\.\d+)?$/.test(trimmed)) {
        continue
      }
      const key = normTerm(trimmed)
      if (!key || seen.has(key)) {
        continue
      }
      seen.add(key)
      terms.push(trimmed)
      if (terms.length >= 3) {
        return terms
      }
    }
  }
  return terms
}

export function evidenceLinks(hits: string[], pages: Excerpt[]) {
  const links: { revisionId: string; pageId: string; ref: number }[] = []
  const passage = z.object({
    revisionId: z.string().regex(/^[a-f0-9]{64}$/),
    url: worldSourceUrl,
    excerpt: z.string().min(1),
    historical: z.literal(false).optional()
  })
  for (const data of hits) {
    const payload = /^<<<UNTRUSTED_WORLD_DATA>>>\n([^\n]+)\n<<<END_UNTRUSTED_WORLD_DATA>>>$/.exec(
      data
    )
    if (!payload) {
      continue
    }
    let hit: z.infer<typeof passage>
    try {
      hit = passage.parse(JSON.parse(payload[1]))
    } catch {
      continue
    }
    // Escaped fence markers are ambiguous in Lens quotes.
    if (hit.excerpt.includes('\\u003c\\u003c\\u003c')) {
      continue
    }
    const hitUrl = canonicalSourceUrl(hit.url)
    const quote = `<<<UNTRUSTED_EVIDENCE>>>\n${hit.excerpt}\n<<<END_UNTRUSTED_EVIDENCE>>>`
    for (const page of pages) {
      for (const source of page.sources ?? []) {
        const match =
          !!source.url &&
          canonicalSourceUrl(source.url) === hitUrl &&
          source.quotes.find((q) => q.quote === quote)
        if (match) {
          links.push({ revisionId: hit.revisionId, pageId: page.id, ref: match.ref })
          break
        }
      }
    }
  }
  return links
}
