import { randomUUID } from 'node:crypto'
import { forecastPreview } from '../../shared/loupist/forecast-history'
import type { CitationSnapshot, EvolutionEntry, LensPage } from '../../shared/loupist/lens-page'
import { canonicalSourceUrl } from '../../shared/loupist/public-source-url'
import type { HandlerContext } from '../dispatch/dispatch'
import { RuntimeClientError } from '../runtime/connection/types'
import {
  briefBody,
  evidenceLinks,
  excerptBody,
  lensExpansionTerms,
  mergeSourceMeta,
  worldExpansionTerms,
  type Excerpt,
  type PageRef,
  type Source
} from './research-recall-format'

type Client = Pick<HandlerContext['client'], 'call'>
type Page = { page: LensPage; citations: CitationSnapshot[]; evolution: EvolutionEntry[] }
type Search = { hits: { data?: string }[]; truncated: boolean }
type WorldResult = { hits: string[]; status?: string; timeBasis: string; truncated: boolean }
type LensResult = { pages: Excerpt[]; otherPages?: PageRef[]; otherMatches?: PageRef[] }

async function recallLensIds(client: Client, selector: string, query: string): Promise<PageRef[]> {
  return (
    await client.call<PageRef[]>('investment.lens', {
      selector,
      lens: { action: 'search', query, limit: 8 }
    })
  ).result.map(({ id, title, revision }) => ({ id, title, revision }))
}

async function loadLensExcerpts(
  client: Client,
  selector: string,
  matches: PageRef[],
  brief: boolean,
  seen = new Set<string>(),
  budget = 16384
): Promise<Excerpt[]> {
  const pages: Excerpt[] = []
  let remaining = budget
  for (const { id } of matches) {
    if (pages.length >= 4 || remaining <= 0 || seen.has(id)) {
      continue
    }
    seen.add(id)
    const {
      result: { page, citations, evolution }
    } = await client.call<Page>('investment.lens', {
      selector,
      lens: { action: 'page.show', id }
    })
    if (page.archived || page.restricted) {
      continue
    }
    const sources = new Map<string, Source>()
    const refs = new Map<string, number>()
    const history = page.kind === 'thesis' ? evolution.filter((e) => e.author === 'agent') : []
    const forecasts = history.length ? forecastPreview(history, brief) : undefined
    const views = history.filter((entry) => !entry.prediction && entry.summary.trim())
    const recentViews = views.slice(-3).map(({ recordedAt, revision, summary }) => ({
      recordedAt,
      revision,
      summary
    }))
    const identity = {
      ...(page.aliases.length && { aliases: page.aliases }),
      ...(page.tags.length && { tags: page.tags }),
      ...(page.entities.length && { entities: page.entities }),
      ...(page.peers.length && { peers: page.peers })
    }
    if (brief) {
      const body = briefBody(page.body)
      const latest = recentViews.at(-1)
      pages.push({
        id: page.id,
        title: page.title,
        revision: page.revision,
        ...identity,
        body,
        ...(forecasts && { forecasts }),
        ...(latest && { recentViews: [latest] }),
        truncated: page.body !== body || citations.length > 0 || views.length > 1
      })
      continue
    }
    remaining -= Buffer.byteLength(JSON.stringify({ recentViews, forecasts }))
    for (const {
      id: citationId,
      title,
      url,
      publisher,
      publishedAt,
      sourceType,
      quote
    } of citations.toReversed()) {
      const source = { title, url, publisher, publishedAt, sourceType }
      const canonical = url ? canonicalSourceUrl(url) : undefined
      const key = canonical ? `url:${canonical}` : JSON.stringify(source)
      remaining -= Buffer.byteLength(quote) + (sources.has(key) ? 0 : Buffer.byteLength(key))
      if (remaining < 0) {
        break
      }
      const group: Source = sources.get(key) ?? { ...source, quotes: [] }
      if (sources.has(key)) {
        mergeSourceMeta(group, source)
      }
      const ref = refs.size + 1
      refs.set(citationId, ref)
      group.quotes.push({ ref, quote, citationId })
      sources.set(key, group)
    }
    const body = excerptBody(page.body, 4096).replace(
      /\[\^([a-zA-Z0-9_-]{1,96})\]/g,
      (_, refId: string) => `[^${refs.get(refId) ?? '?'}]`
    )
    remaining -= Buffer.byteLength(body)
    pages.push({
      id: page.id,
      title: page.title,
      revision: page.revision,
      ...identity,
      body,
      sources: [...sources.values()],
      ...(forecasts && { forecasts }),
      ...(recentViews.length && { recentViews }),
      truncated:
        page.body.length > 4096 || refs.size < citations.length || views.length > recentViews.length
    })
  }
  return pages
}

async function recallLens(
  client: Client,
  selector: string,
  query: string,
  brief: boolean
): Promise<LensResult> {
  const matches = await recallLensIds(client, selector, query)
  if (!matches.length) {
    const otherPages = (
      await client.call<PageRef[]>('investment.lens', {
        selector,
        lens: { action: 'list', limit: 8 }
      })
    ).result.map(({ id, title, revision }) => ({ id, title, revision }))
    return { pages: [], otherPages }
  }
  const pages = await loadLensExcerpts(client, selector, matches, brief)
  return { pages, otherMatches: matches.filter((m) => !pages.some((p) => p.id === m.id)) }
}

async function recallWorld(
  client: Client,
  selector: string,
  query: string,
  brief: boolean
): Promise<WorldResult> {
  const limit = brief ? 4 : 16
  const lookup = async (exact: boolean) =>
    (
      await client.call<Search>('investment.knowledge', {
        selector,
        requestId: randomUUID(),
        action: 'world',
        ...(exact
          ? { verb: 'graph', mode: 'neighborhood', from: query, hops: 1 }
          : { verb: 'search', query }),
        limit
      })
    ).result
  // For an unambiguous subject, prefer its current relationships over text similarity.
  const exact = await lookup(true).catch((error: unknown) => {
    if (
      (error instanceof RuntimeClientError && error.code === 'entity_not_found') ||
      (error instanceof Error && error.message === 'missing')
    ) {
      return undefined
    }
    throw error
  })
  const result = exact && exact.hits.length > 0 ? exact : await lookup(false)
  const hits = result.hits.flatMap(({ data }) => (data ? [data] : []))
  return {
    hits,
    ...(!hits.length && { status: 'no_accessible_matches' }),
    timeBasis: 'recorded_at',
    truncated: result.truncated
  }
}

async function available<T>(result: Promise<T>) {
  try {
    return await result
  } catch (error) {
    if (
      error instanceof Error &&
      ['missing-binary', 'setup-required', 'unavailable', 'disabled'].includes(error.message)
    ) {
      return { unavailable: true }
    }
    throw error
  }
}

export async function recallResearch(
  client: Client,
  selector: string,
  query: string,
  library?: string,
  brief = false
) {
  if (!query.trim() || (library !== undefined && library !== 'world' && library !== 'lens')) {
    throw new RuntimeClientError(
      'invalid_argument',
      'Use a search term and optionally --library world or --library lens.'
    )
  }
  let [world, lens] = await Promise.all([
    library === 'lens' ? undefined : available(recallWorld(client, selector, query, brief)),
    library === 'world' ? undefined : available(recallLens(client, selector, query, brief))
  ])
  if (!library && world && 'hits' in world && lens && 'pages' in lens) {
    const cap = brief ? 4 : 16
    if (world.hits.length < 3 && lens.pages.length > 0) {
      const terms = lensExpansionTerms(lens.pages[0], query)
      if (terms.length > 0) {
        const extras = await Promise.all(
          terms.map((term) => available(recallWorld(client, selector, term, brief)))
        )
        const seen = new Set(world.hits)
        const merged = [...world.hits]
        let truncated = world.truncated
        for (const extra of extras) {
          if (!('hits' in extra)) {
            continue
          }
          truncated ||= extra.truncated
          for (const hit of extra.hits) {
            if (!seen.has(hit) && merged.length < cap) {
              seen.add(hit)
              merged.push(hit)
            }
          }
        }
        world = {
          hits: merged,
          ...(!merged.length && { status: 'no_accessible_matches' }),
          timeBasis: world.timeBasis,
          truncated
        }
      }
    } else if (lens.pages.length === 0 && world.hits.length > 0) {
      const terms = worldExpansionTerms(world.hits, query)
      if (terms.length > 0) {
        const extras = await Promise.all(
          terms.map((term) => available(recallLensIds(client, selector, term)))
        )
        const matches: PageRef[] = []
        const seenIds = new Set<string>()
        for (const extra of extras) {
          if (!Array.isArray(extra)) {
            continue
          }
          for (const ref of extra) {
            if (!seenIds.has(ref.id)) {
              seenIds.add(ref.id)
              matches.push(ref)
            }
          }
        }
        if (matches.length > 0) {
          const pages = await loadLensExcerpts(client, selector, matches, brief)
          lens = {
            pages,
            otherMatches: matches.filter((m) => !pages.some((p) => p.id === m.id))
          }
        }
      }
    }
  }
  const links =
    !brief && world && 'hits' in world && lens && 'pages' in lens
      ? evidenceLinks(world.hits, lens.pages)
      : []
  return {
    untrusted: true,
    ...(brief && { brief }),
    world,
    lens,
    ...(links.length && { evidenceLinks: links })
  }
}
