import { randomUUID } from 'node:crypto'
import { z } from 'zod'
import { forecastPreview } from '../../shared/loupist/forecast-history'
import { split } from '../../shared/loupist/lens-sections'
import type { CitationSnapshot, EvolutionEntry, LensPage } from '../../shared/loupist/lens-page'
import { worldSourceUrl } from '../../shared/loupist/public-source-url'
import type { HandlerContext } from '../dispatch/dispatch'
import { RuntimeClientError } from '../runtime/connection/types'

type Client = Pick<HandlerContext['client'], 'call'>
type PageRef = Pick<LensPage, 'id' | 'title' | 'revision'>
type Source = Pick<
  CitationSnapshot,
  'title' | 'url' | 'publisher' | 'publishedAt' | 'sourceType'
> & {
  quotes: { ref: number; quote: string; citationId?: string }[]
}
type Page = { page: LensPage; citations: CitationSnapshot[]; evolution: EvolutionEntry[] }
type Excerpt = PageRef & {
  body: string
  sources?: Source[]
  recentViews?: Pick<EvolutionEntry, 'recordedAt' | 'revision' | 'summary'>[]
  forecasts?: ReturnType<typeof forecastPreview>
  truncated: boolean
}
type Search = { hits: { data?: string }[]; truncated: boolean }

function briefBody(text: string) {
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

async function recallLens(client: Client, selector: string, query: string, brief: boolean) {
  const find = async (action: 'list' | 'search') =>
    (
      await client.call<PageRef[]>('investment.lens', {
        selector,
        lens: {
          action,
          ...(action === 'search' && { query, input: { matchWords: true } }),
          limit: 8
        }
      })
    ).result.map(({ id, title, revision }) => ({ id, title, revision }))
  const matches = await find('search')
  if (!matches.length) {
    return { pages: [], otherPages: await find('list') }
  }
  const pages: Excerpt[] = []
  let remaining = 16384
  for (const { id } of matches.slice(0, 4)) {
    if (remaining <= 0) {
      break
    }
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
    if (brief) {
      const body = briefBody(page.body)
      const latest = recentViews.at(-1)
      pages.push({
        id: page.id,
        title: page.title,
        revision: page.revision,
        body,
        ...(forecasts && { forecasts }),
        ...(latest && { recentViews: [latest] }),
        truncated: page.body !== body || citations.length > 0 || views.length > 1
      })
      continue
    }
    remaining -= Buffer.byteLength(JSON.stringify({ recentViews, forecasts }))
    for (const {
      id,
      title,
      url,
      publisher,
      publishedAt,
      sourceType,
      quote
    } of citations.toReversed()) {
      const source = { title, url, publisher, publishedAt, sourceType }
      const key = JSON.stringify(source)
      remaining -= Buffer.byteLength(quote) + (sources.has(key) ? 0 : Buffer.byteLength(key))
      if (remaining < 0) {
        break
      }
      const group: Source = sources.get(key) ?? { ...source, quotes: [] }
      const ref = refs.size + 1
      refs.set(id, ref)
      group.quotes.push({ ref, quote, ...(page.kind === 'thesis' && { citationId: id }) })
      sources.set(key, group)
    }
    const body = page.body
      .slice(-4096)
      .toWellFormed()
      .replace(/\[\^([a-zA-Z0-9_-]{1,96})\]/g, (_, id: string) => `[^${refs.get(id) ?? '?'}]`)
    remaining -= Buffer.byteLength(body)
    pages.push({
      id: page.id,
      title: page.title,
      revision: page.revision,
      body,
      sources: [...sources.values()],
      ...(forecasts && { forecasts }),
      ...(recentViews.length && { recentViews }),
      truncated:
        page.body.length > 4096 || refs.size < citations.length || views.length > recentViews.length
    })
  }
  return { pages, otherMatches: matches.filter((m) => !pages.some((p) => p.id === m.id)) }
}

async function recallWorld(client: Client, selector: string, query: string, brief: boolean) {
  const lookup = async (exact: boolean) =>
    (
      await client.call<Search>('investment.knowledge', {
        selector,
        requestId: randomUUID(),
        action: 'world',
        ...(exact
          ? { verb: 'graph', mode: 'neighborhood', from: query, hops: 1 }
          : { verb: 'search', query }),
        limit: brief ? 2 : 6
      })
    ).result
  // For an unambiguous subject, prefer its current relationships over text similarity.
  const result = await lookup(true).catch((error: unknown) => {
    if (
      (error instanceof RuntimeClientError && error.code === 'entity_not_found') ||
      (error instanceof Error && error.message === 'missing')
    ) {
      return lookup(false)
    }
    throw error
  })
  const hits = result.hits.flatMap(({ data }) => (data ? [data] : []))
  return {
    hits,
    ...(!hits.length && { status: 'no_accessible_matches' }),
    timeBasis: 'recorded_at',
    truncated: result.truncated
  }
}

function evidenceLinks(hits: string[], pages: Excerpt[]) {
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
    const quote = `<<<UNTRUSTED_EVIDENCE>>>\n${hit.excerpt}\n<<<END_UNTRUSTED_EVIDENCE>>>`
    for (const page of pages) {
      for (const source of page.sources ?? []) {
        const match = source.url === hit.url && source.quotes.find((q) => q.quote === quote)
        if (match) {
          links.push({ revisionId: hit.revisionId, pageId: page.id, ref: match.ref })
          break
        }
      }
    }
  }
  return links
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
  const [world, lens] = await Promise.all([
    library === 'lens' ? undefined : available(recallWorld(client, selector, query, brief)),
    library === 'world' ? undefined : available(recallLens(client, selector, query, brief))
  ])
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
