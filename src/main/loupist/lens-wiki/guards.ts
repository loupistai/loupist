import { LoupistDomainError } from '../../../shared/loupist/domain-error'
import { isReservedLensId } from '../../../shared/loupist/lens-id'
import type { CitationSnapshot, PageDraft } from '../../../shared/loupist/lens-page'
import type { EntityRef } from '../../../shared/loupist/lens-wiki'
import { canonicalSourceUrl } from '../../../shared/loupist/public-source-url'
import { listingIdentity } from '../asset-cache/entity-ref'
import type { LensLibrary } from './store'
import { omitUserSections } from './markdown'

const key = (text: string) =>
  text
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]/gu, '')

// Sample ordered character shingles so scripts without word separators get the same check.
function quoteMatcher(text: string) {
  const quote = key(text)
  const chars = Array.from(quote)
  const parts = new Set<string>()
  if (chars.length >= 20) {
    for (let i = 0; i < 24; i++) {
      const at = Math.floor(((chars.length - 4) * i) / 23)
      parts.add(chars.slice(at, at + 4).join(''))
    }
  }
  const numbers = quote.match(/\p{N}+/gu)?.join('|')
  const minimum = Math.ceil(parts.size * 0.75)
  return (body: string) => {
    if (body.includes(quote)) {
      return !!quote
    }
    if (parts.size < 16 || body.length < quote.length * 0.75) {
      return false
    }
    let remaining = parts.size
    let hits = 0
    let first = 0
    let last = -1
    for (const part of parts) {
      if (hits + remaining-- < minimum) {
        return false
      }
      const at = body.indexOf(part, last + 1)
      if (at === -1) {
        continue
      }
      // A repeated heading or a distant paragraph cannot supply the rest of a match.
      if (!hits || at - first > quote.length * 1.25) {
        first = at
        hits = 0
      }
      last = at
      hits++
    }
    return (
      hits >= minimum &&
      body
        .slice(first, last + 4)
        .match(/\p{N}+/gu)
        ?.join('|') === numbers
    )
  }
}

function identity(ref: EntityRef) {
  const ids = ref.identifiers
  const values = [
    `key:${key(ref.key)}`,
    ...[ref.name, ...(ref.aliases ?? [])].map((alias) => `name:${key(alias)}`)
  ]
  if (ids?.figi) {
    values.push(`figi:${ids.figi.value}`)
  }
  if (ids?.isin) {
    values.push(`isin:${key(ids.isin)}`)
  }
  if (ids?.lei) {
    values.push(`lei:${key(ids.lei)}`)
  }
  if (ids?.listing) {
    const listing = listingIdentity(ids.listing)
    values.push(
      `ticker:${key(ids.listing.mic ?? ids.listing.exchange ?? '')}:${key(ids.listing.ticker)}`
    )
    if (listing) {
      values.push(`ticker:${key(listing.market)}:${key(listing.ticker)}`)
    }
  }
  if (ids?.instrument) {
    values.push(`instrument:${ids.instrument.category}:${key(ids.instrument.symbol)}`)
  }
  return values
}

function independent(groups: string[][]) {
  const sets: Set<string>[] = []
  for (const group of groups) {
    const connected = new Set(group)
    for (let i = sets.length - 1; i >= 0; i--) {
      if (!group.some((item) => sets[i].has(item))) {
        continue
      }
      for (const other of sets[i]) {
        connected.add(other)
      }
      sets.splice(i, 1)
    }
    sets.push(connected)
  }
  return sets.length >= 2
}

function sourceKeys(item: CitationSnapshot) {
  const keys = [`quote:${key(item.quote)}`, `title:${key(item.title)}`]
  if (item.publisher) {
    keys.push(`publisher:${key(item.publisher)}`)
  }
  if (item.url) {
    const url = new URL(item.url)
    keys.push(`url:${url.hostname.replace(/^www\./, '')}${url.pathname.replace(/\/+$/, '')}`)
  }
  return keys
}

export function citationRefs(body: string) {
  return [...new Set(Array.from(body.matchAll(/\[\^([a-zA-Z0-9_-]{1,96})\]/g), (m) => m[1]))]
}

export function citationForPage(citation: CitationSnapshot, id: string) {
  return citation.pageIds.includes(id) && (citation.origin !== 'legacy' || isReservedLensId(id))
}

export function guardEvidence(
  library: LensLibrary,
  draft: PageDraft,
  incoming: CitationSnapshot[],
  automaticMethod: boolean,
  publicOnly: boolean
) {
  const refs = citationRefs(draft.body)
  const visible = publicOnly
    ? citationRefs(omitUserSections(library.pages.find((page) => page.id === draft.id)?.body ?? ''))
    : undefined
  const available = new Map(
    library.citations
      .filter((item) => citationForPage(item, draft.id) && (!visible || visible.includes(item.id)))
      .map((item) => [item.id, item])
  )
  for (const item of incoming) {
    if (
      item.pageIds.length !== 1 ||
      item.pageIds[0] !== draft.id ||
      available.has(item.id) ||
      library.citations.some((c) => c.id === item.id)
    ) {
      throw new LoupistDomainError('invalid_citation')
    }
    available.set(item.id, item)
  }
  if (refs.some((id) => !available.has(id))) {
    throw new LoupistDomainError('missing_citation')
  }
  const evidence = [...available.values()].filter(
    (item) => refs.includes(item.id) || incoming.includes(item)
  )
  if (evidence.some((item) => item.sourceType === 'wiki' || item.sourceType === 'method')) {
    throw new LoupistDomainError('wiki_is_not_primary_evidence')
  }
  // An original excerpt can recur in a synthesis after a subject page quoted it verbatim.
  const alreadySourced = (item: CitationSnapshot) => {
    const incomingUrl = item.url ? canonicalSourceUrl(item.url) : undefined
    return (
      !automaticMethod &&
      !!incomingUrl &&
      item.origin === 'external_source' &&
      library.citations.some(
        (previous) =>
          previous.origin === 'external_source' &&
          !!previous.url &&
          canonicalSourceUrl(previous.url) === incomingUrl &&
          previous.sourceType !== 'wiki' &&
          previous.sourceType !== 'method' &&
          (previous.quote === item.quote ||
            (previous.sourceType === item.sourceType && previous.publisher === item.publisher)) &&
          previous.quote.includes(item.quote) &&
          library.pages.some(
            (page) =>
              previous.pageIds.includes(page.id) &&
              !page.archived &&
              !page.restricted &&
              page.kind !== 'method' &&
              citationRefs(omitUserSections(page.body)).includes(previous.id)
          )
      )
    )
  }
  const pending = incoming.map((item) => ({ item, matches: quoteMatcher(item.quote) }))
  for (const revision of library.revisions) {
    if (!pending.length) {
      break
    }
    if (revision.restricted || (revision.updatedBy !== 'agent' && revision.kind !== 'method')) {
      continue
    }
    const body = key(omitUserSections(revision.body))
    for (let i = pending.length - 1; i >= 0; i--) {
      const { item, matches } = pending[i]
      if (matches(body)) {
        if (!alreadySourced(item)) {
          throw new LoupistDomainError('wiki_is_not_primary_evidence')
        }
        pending.splice(i, 1)
      }
    }
  }
  if (!automaticMethod) {
    return
  }
  const primary = evidence.filter(
    (item) =>
      refs.includes(item.id) &&
      ['filing', 'transcript', 'dataset', 'report', 'article'].includes(item.sourceType) &&
      (item.url || item.publisher) &&
      item.origin !== 'imported_bundle' &&
      item.origin !== 'legacy'
  )
  if (!independent(draft.entities.map(identity)) || !independent(primary.map(sourceKeys))) {
    throw new LoupistDomainError('insufficient_independent_evidence')
  }
}
