import {
  citationsCompatibleOnUrl,
  mergeCompatibleSourceMeta
} from '../../../../shared/loupist/citation-grouping'
import type { CitationSnapshot } from '../../../../shared/loupist/lens-page'
import { canonicalSourceUrl } from '../../../../shared/loupist/public-source-url'

export type GroupedCitedSource = {
  key: string
  index: number
  primary: CitationSnapshot
  citationIds: string[]
  quotes: { id: string; ids: string[]; quote: string }[]
}

const normSourceText = (value: string) =>
  value.normalize('NFKC').trim().toLowerCase().replace(/\s+/g, ' ')

function citationDocumentKey(item: CitationSnapshot): string {
  return `doc:${item.sourceType}|${normSourceText(item.title)}|${normSourceText(item.publisher ?? '')}|${item.publishedAt?.slice(0, 10) ?? ''}`
}

function richerCitation(current: CitationSnapshot, candidate: CitationSnapshot): CitationSnapshot {
  const score = (item: CitationSnapshot) =>
    (item.url ? 4 : 0) +
    (item.publisher ? 2 : 0) +
    (item.publishedAt ? 2 : 0) +
    (item.title.trim() ? 1 : 0)
  return score(candidate) > score(current) ? candidate : current
}

export function groupCitedSources(body: string, citations: CitationSnapshot[]) {
  const refs = new Set([...body.matchAll(/\[\^([a-zA-Z0-9_-]{1,96})\]/g)].map((m) => m[1]))
  const byCitationId = new Map(citations.map((item) => [item.id, item]))
  const groups: GroupedCitedSource[] = []
  const byDocKey = new Map<string, GroupedCitedSource>()
  const byUrl = new Map<string, GroupedCitedSource[]>()
  const byId = new Map<string, GroupedCitedSource>()
  const seenQuotes = new Map<string, Map<string, { id: string; ids: string[]; quote: string }>>()
  for (const id of refs) {
    const item = byCitationId.get(id)
    if (!item) {
      continue
    }
    const canonical = item.url ? canonicalSourceUrl(item.url) : undefined
    let group: GroupedCitedSource | undefined
    if (canonical) {
      const bucket = byUrl.get(canonical)
      group = bucket?.find((entry) => citationsCompatibleOnUrl(entry.primary, item))
      if (!group) {
        const nextBucket = bucket ?? []
        const key =
          nextBucket.length === 0 ? `url:${canonical}` : `url:${canonical}#${nextBucket.length}`
        group = {
          key,
          index: groups.length + 1,
          primary: item,
          citationIds: [],
          quotes: []
        }
        nextBucket.push(group)
        byUrl.set(canonical, nextBucket)
        groups.push(group)
        seenQuotes.set(key, new Map())
      } else {
        const merged = { ...richerCitation(group.primary, item) }
        mergeCompatibleSourceMeta(merged, group.primary)
        mergeCompatibleSourceMeta(merged, item)
        group.primary = merged
      }
    } else {
      const key = citationDocumentKey(item)
      group = byDocKey.get(key)
      if (!group) {
        group = {
          key,
          index: groups.length + 1,
          primary: item,
          citationIds: [],
          quotes: []
        }
        byDocKey.set(key, group)
        groups.push(group)
        seenQuotes.set(key, new Map())
      } else {
        group.primary = richerCitation(group.primary, item)
      }
    }
    group.citationIds.push(id)
    byId.set(id, group)
    const normalizedQuote = normSourceText(item.quote)
    const seen = seenQuotes.get(group.key)!
    const existingQuote = seen.get(normalizedQuote)
    if (!existingQuote) {
      const entry = { id, ids: [id], quote: item.quote }
      seen.set(normalizedQuote, entry)
      group.quotes.push(entry)
    } else {
      existingQuote.ids.push(id)
    }
  }
  return { groups, byId }
}

export function citedSources(body: string, citations: CitationSnapshot[]) {
  return groupCitedSources(body, citations).groups.map((group) => group.primary)
}
