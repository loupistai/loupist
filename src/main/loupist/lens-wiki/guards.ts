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

// For short claims allow one letter edit, keeping all numbers literal.
function shortClaim(chars: string[]) {
  const edits = chars.flatMap((char, index) => {
    const before = chars.slice(0, index).join('')
    const after = chars.slice(index + 1).join('')
    const variants = [`${before}\\p{L}${char}${after}`]
    if (/\p{L}/u.test(char)) {
      variants.push(`${before}\\p{L}?${after}`)
    }
    return variants
  })
  return new RegExp(edits.join('|'), 'u')
}

// Sample ordered character shingles so scripts without word separators get the same check.
function quoteMatcher(text: string) {
  const quote = key(text)
  const chars = Array.from(quote)
  if (chars.length < 20) {
    const edited = chars.length >= 15 ? shortClaim(chars) : undefined
    return (body: string) => !!quote && (body.includes(quote) || !!edited?.test(body))
  }
  const parts = new Set<string>()
  for (let i = 0; i < 24; i++) {
    const at = Math.floor(((chars.length - 4) * i) / 23)
    parts.add(chars.slice(at, at + 4).join(''))
  }
  const samples = [...parts]
  const numbers = quote.match(/\p{N}+/gu)?.join('|')
  const minimum = Math.ceil(parts.size * 0.75)
  return (body: string) => {
    if (body.includes(quote)) {
      return true
    }
    if (parts.size < 16 || body.length < quote.length * 0.75) {
      return false
    }
    const positions: number[] = []
    let misses = 0
    for (const part of samples) {
      const at = body.indexOf(part)
      if (at === -1 && ++misses > samples.length - minimum) {
        return false
      }
      positions.push(at === -1 ? Infinity : at)
    }
    // Visit hits in body order. Keep the latest start for each ordered chain length and ending shingle.
    const starts = samples.map(() => new Int32Array(samples.length + 1).fill(-1))
    for (;;) {
      const at = Math.min(...positions)
      if (at === Infinity) {
        return false
      }
      const index = positions.indexOf(at)
      const current = starts[index]
      current[1] = at
      for (let i = 0; i < index; i++) {
        const previous = starts[i]
        for (let count = 1; count <= i + 1; count++) {
          const first = previous[count]
          if (first <= current[count + 1] || at - first > quote.length * 1.25) {
            continue
          }
          current[count + 1] = first
          if (
            count + 1 >= minimum &&
            body
              .slice(first, at + samples[index].length)
              .match(/\p{N}+/gu)
              ?.join('|') === numbers
          ) {
            return true
          }
        }
      }
      const next = body.indexOf(samples[index], at + 1)
      positions[index] = next === -1 ? Infinity : next
    }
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
