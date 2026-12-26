import { assignUrlCitationGroups, mergeCompatibleSourceMeta } from './citation-grouping'
import type { CitationSnapshot } from './lens-page'
import { canonicalSourceUrl } from './public-source-url'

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
  const citedItems: CitationSnapshot[] = []
  const urlBuckets = new Map<string, CitationSnapshot[]>()
  for (const id of refs) {
    const item = byCitationId.get(id)
    if (!item) {
      continue
    }
    citedItems.push(item)
    const canonical = item.url ? canonicalSourceUrl(item.url) : undefined
    if (canonical) {
      const bucket = urlBuckets.get(canonical) ?? []
      bucket.push(item)
      urlBuckets.set(canonical, bucket)
    }
  }
  const resolvedById = new Map<string, string>()
  for (const [canonical, bucket] of urlBuckets) {
    const assignments = assignUrlCitationGroups(bucket)
    for (let i = 0; i < bucket.length; i++) {
      resolvedById.set(bucket[i].id, `${canonical}\0${assignments[i].groupKey}`)
    }
  }
  const groups: GroupedCitedSource[] = []
  const byDocKey = new Map<string, GroupedCitedSource>()
  const byUrlGroup = new Map<string, GroupedCitedSource>()
  const urlGroupCount = new Map<string, number>()
  const byId = new Map<string, GroupedCitedSource>()
  const seenQuotes = new Map<string, Map<string, { id: string; ids: string[]; quote: string }>>()
  for (const item of citedItems) {
    const id = item.id
    const canonical = item.url ? canonicalSourceUrl(item.url) : undefined
    let group: GroupedCitedSource | undefined
    if (canonical) {
      const urlGroupKey = resolvedById.get(id)
      if (!urlGroupKey) {
        throw new Error('Unassigned citation')
      }
      group = byUrlGroup.get(urlGroupKey)
      if (!group) {
        const count = urlGroupCount.get(canonical) ?? 0
        const key = count === 0 ? `url:${canonical}` : `url:${canonical}#${count}`
        urlGroupCount.set(canonical, count + 1)
        group = {
          key,
          index: groups.length + 1,
          primary: item,
          citationIds: [],
          quotes: []
        }
        byUrlGroup.set(urlGroupKey, group)
        groups.push(group)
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
      } else {
        group.primary = richerCitation(group.primary, item)
      }
    }
    group.citationIds.push(id)
    byId.set(id, group)
    const normalizedQuote = normSourceText(item.quote)
    let seen = seenQuotes.get(group.key)
    if (!seen) {
      seen = new Map()
      seenQuotes.set(group.key, seen)
    }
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
