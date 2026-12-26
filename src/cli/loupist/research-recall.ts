import { recallHealth } from '../../shared/loupist/recall-health'
import { randomUUID } from 'node:crypto'
import { forecastPreview } from '../../shared/loupist/forecast-history'
import type { CitationSnapshot, EvolutionEntry, LensPage } from '../../shared/loupist/lens-page'
import { RuntimeClientError } from '../runtime/connection/types'
import type { ResearchClient } from './research-client'
import {
  briefBody,
  evidenceLinks,
  excerptBody,
  groupLensCitations,
  lensExpansionTerms,
  mergeWorldHits,
  worldExpansionTerms,
  type Excerpt,
  type PageRef
} from '../../shared/loupist/research-recall-format'

type Page = {
  issues?: Excerpt['issues']
  page: LensPage
  citations: CitationSnapshot[]
  evolution: EvolutionEntry[]
}
type LensMatch = PageRef & { excerpt?: Page }
type Search = { hits: { data?: string }[]; truncated: boolean }
type WorldResult = { hits: string[]; status?: string; timeBasis: string; truncated: boolean }
type LensResult = { pages: Excerpt[]; otherPages?: PageRef[]; otherMatches?: PageRef[] }

async function searchLens(
  client: ResearchClient,
  selector: string,
  query: string
): Promise<LensMatch[]> {
  return (
    await client.call<LensMatch[]>('investment.lens', {
      selector,
      lens: { action: 'search', input: { recall: true, excerpts: true }, query, limit: 8 }
    })
  ).result
}

async function loadLensExcerpts(
  client: ResearchClient,
  selector: string,
  matches: LensMatch[],
  brief: boolean
): Promise<LensResult> {
  const pages: Excerpt[] = []
  const seen = new Set<string>()
  let remaining = 16384
  for (const { id, excerpt } of matches) {
    if (pages.length >= 4 || remaining <= 0 || seen.has(id)) {
      continue
    }
    seen.add(id)
    // Older hosts and oversized replies return references without inline excerpts.
    const { page, citations, evolution, issues } =
      excerpt ??
      (
        await client.call<Page>('investment.lens', {
          selector,
          lens: { action: 'page.show', id, input: { excerptOnly: true, recall: true } }
        })
      ).result
    if (page.archived || page.restricted) {
      continue
    }
    const history = page.kind === 'thesis' ? evolution.filter((e) => e.author === 'agent') : []
    const forecasts = history.length ? forecastPreview(history, brief) : undefined
    const views = history.filter((entry) => !entry.prediction && entry.summary.trim())
    const recentViews = views.slice(-3).map(({ recordedAt, revision, summary }) => ({
      recordedAt,
      revision,
      summary
    }))
    const identity = {
      ...(issues?.length && { issues }),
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
    const grouped = groupLensCitations(citations, remaining)
    const { sources, refs } = grouped
    remaining = grouped.remaining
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
      sources,
      ...(forecasts && { forecasts }),
      ...(recentViews.length && { recentViews }),
      truncated:
        page.body.length > 4096 || refs.size < citations.length || views.length > recentViews.length
    })
  }
  const otherMatches = matches
    .filter((m) => !pages.some((p) => p.id === m.id))
    .map(({ id, title, revision }) => ({ id, title, revision }))
  return { pages, otherMatches }
}

async function recallLens(
  client: ResearchClient,
  selector: string,
  query: string,
  brief: boolean
): Promise<LensResult> {
  const matches = await searchLens(client, selector, query)
  if (!matches.length) {
    const otherPages = (
      await client.call<PageRef[]>('investment.lens', {
        selector,
        lens: { action: 'list', input: { recall: true }, limit: 8 }
      })
    ).result.map(({ id, title, revision }) => ({ id, title, revision }))
    return { pages: [], otherPages }
  }
  return loadLensExcerpts(client, selector, matches, brief)
}

async function recallWorld(
  client: ResearchClient,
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
        recall: true,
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
  client: ResearchClient,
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
        const merged = mergeWorldHits(
          [...world.hits, ...extras.flatMap((extra) => ('hits' in extra ? extra.hits : []))],
          cap
        )
        world = {
          hits: merged.hits,
          ...(!merged.hits.length && { status: 'no_accessible_matches' }),
          timeBasis: world.timeBasis,
          truncated:
            merged.truncated ||
            world.truncated ||
            extras.some((extra) => 'truncated' in extra && extra.truncated)
        }
      }
    } else if (lens.pages.length === 0 && world.hits.length > 0) {
      const terms = worldExpansionTerms(world.hits, query)
      if (terms.length > 0) {
        const extras = await Promise.all(
          terms.map((term) => available(searchLens(client, selector, term)))
        )
        const matches: LensMatch[] = []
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
          lens = await loadLensExcerpts(client, selector, matches, brief)
        }
      }
    }
  }
  const links =
    !brief && world && 'hits' in world && lens && 'pages' in lens
      ? evidenceLinks(world.hits, lens.pages)
      : []
  const healthSignals = recallHealth(
    world && 'hits' in world ? world.hits : [],
    lens && 'pages' in lens ? lens.pages : []
  )
  return {
    ...(healthSignals.length && { healthSignals }),
    untrusted: true,
    ...(brief && { brief }),
    world,
    lens,
    ...(links.length && { evidenceLinks: links })
  }
}
