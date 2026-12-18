import { fence, restricted } from '../../../shared/loupist/world-disclosure'
import type { WorldPage } from '../../../shared/loupist/world-query'
import type { WorldRevision } from '../../../shared/world-editor'
import type { AuthorResult } from '../world/operation'

export { fence, restricted }

export function discloseRevisions(
  snapshot: AuthorResult,
  desktop: boolean,
  verb: 'list' | 'history' | 'show',
  ref?: string
) {
  const { revisions, origins } = snapshot
  const reusable = new Set(snapshot.reusable)
  const visible = revisions
    .filter((row) => row.available || (desktop && verb === 'history'))
    .filter((row) => (verb === 'show' ? row.revisionId === ref : verb === 'history' || row.current))
    .map((row) => disclose(row, origins?.[row.revisionId], desktop, reusable.has(row.revisionId)))
  return verb === 'show' ? (visible[0] ?? null) : visible
}

export function disclose(
  row: WorldRevision,
  origins: readonly string[] | undefined,
  desktop: boolean,
  reusable = false
) {
  if (desktop) {
    return row
  }
  const { revisionId, recordedAt, current, available } = row
  const ref = { revisionId, recordedAt, current, available }
  if (reusable) {
    const { title, url, source, start, end, from, relation, to } = row
    return {
      ...ref,
      data: fence(
        JSON.stringify({
          title,
          url,
          from,
          relation,
          to,
          excerpt: source.slice(start, end),
          originTaintJson: ['chat_authored'],
          authorityRank: 10
        })
      )
    }
  }
  return restricted(origins) ? ref : { ...ref, data: fence(JSON.stringify(row)) }
}

// The native cut admits evidence before indexing, grouping or comparing it.
export function discloseWorldPage(page: WorldPage, desktop: boolean) {
  if (desktop) {
    return page
  }
  const { hits, nodes, edges, sharedNeighbors, sharedRelations, alignedMetrics, ...summary } = page
  return {
    ...summary,
    hits: hits.map((hit) => ({
      revisionId: hit.revisionId,
      recordedAt: hit.recordedAt,
      data: fence(JSON.stringify(hit))
    })),
    data: fence(JSON.stringify({ nodes, edges, sharedNeighbors, sharedRelations, alignedMetrics }))
  }
}
