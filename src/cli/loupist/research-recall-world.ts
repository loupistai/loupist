import { randomUUID } from 'node:crypto'
import { mergeWorldHits } from '../../shared/loupist/research-recall-format'
import { RuntimeClientError } from '../runtime/connection/types'
import type { ResearchClient } from './research-client'

type Search = { hits: { data?: string }[]; truncated: boolean }
const visible = (page: Search) => page.hits.flatMap(({ data }) => (data ? [data] : []))

export async function recallWorld(
  client: ResearchClient,
  selector: string,
  query: string,
  brief: boolean,
  expand = !brief
) {
  const limit = brief ? 4 : 16
  const lookup = async (mode: 'neighborhood' | 'search' | 'ppr', from = false) =>
    (
      await client.call<Search>('investment.knowledge', {
        selector,
        requestId: randomUUID(),
        action: 'world',
        recall: true,
        ...(mode === 'search'
          ? { verb: 'search' }
          : { verb: 'graph', mode, hops: mode === 'ppr' ? 4 : 1 }),
        ...(from ? { from: query } : { query }),
        limit: mode === 'ppr' ? 8 : limit
      })
    ).result
  const exact = await lookup('neighborhood', true).catch((error: unknown) => {
    if (
      (error instanceof RuntimeClientError && error.code === 'entity_not_found') ||
      (error instanceof Error && error.message === 'missing')
    ) {
      return undefined
    }
    throw error
  })
  const direct = exact && exact.hits.length > 0 ? exact : await lookup('search')
  const hits = visible(direct)
  if (expand && hits.length > 0 && hits.length < (direct === exact ? 3 : 4)) {
    const graph = await lookup('ppr', direct === exact)
    const merged = mergeWorldHits([...hits, ...visible(graph)], hits.length + 4)
    return {
      hits: merged.hits,
      timeBasis: 'recorded_at',
      truncated: merged.truncated || direct.truncated || graph.truncated
    }
  }
  return {
    hits,
    ...(!hits.length && { status: 'no_accessible_matches' }),
    timeBasis: 'recorded_at',
    truncated: direct.truncated
  }
}
