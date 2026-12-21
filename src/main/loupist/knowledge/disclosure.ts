import { fence, restricted } from '../../../shared/loupist/world-disclosure'
import type { WorldPage } from '../../../shared/loupist/world-query'
import type { WorldRevision } from '../../../shared/world-editor'
import type { AuthorResult } from '../world/operation'

export { fence, restricted }

export function discloseRevisions(
  snapshot: AuthorResult,
  desktop: boolean,
  verb: 'list' | 'history' | 'show',
  ref?: string,
  chat = false
) {
  const { revisions, origins } = snapshot
  const visible = revisions
    .filter((row) => row.available || (desktop && verb === 'history'))
    .filter((row) => (verb === 'show' ? row.revisionId === ref : verb === 'history' || row.current))
    .filter(
      (row) =>
        !chat ||
        (row.audience === 'public' && !restricted(origins?.[row.revisionId])) ||
        (row.audience === 'project' && row.current)
    )
    .map((row) => disclose(row, origins?.[row.revisionId], desktop, chat))
  return verb === 'show' ? (visible[0] ?? null) : visible
}

export function disclose(
  row: WorldRevision,
  origins: readonly string[] | undefined,
  desktop: boolean,
  chat = false
) {
  if (desktop) {
    return row
  }
  const { revisionId, recordedAt, current, available } = row
  const ref = { revisionId, recordedAt, current, available }
  if (chat && row.audience === 'project' && row.current && row.available) {
    const { title, url, source, start, end, from, relation, to } = row
    return {
      ...ref,
      data: fence(
        JSON.stringify({
          title,
          url,
          publisher: row.publisher,
          promoted: row.promoted,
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
  return row.audience !== 'public' || restricted(origins)
    ? ref
    : { ...ref, data: fence(JSON.stringify(row)) }
}

// The native cut admits evidence before indexing, grouping or comparing it.
export function discloseWorldPage(page: WorldPage, desktop: boolean, projectAsOf?: string) {
  if (projectAsOf) {
    return {
      audience: 'project',
      asOf: projectAsOf,
      timeBasis: page.timeBasis,
      generation: page.generation,
      cursor: page.cursor,
      truncated: page.truncated,
      nodes: page.nodes,
      edges: page.edges,
      canvas: page.canvas,
      collapsed: page.collapsed,
      sharedNeighbors: page.sharedNeighbors,
      sharedRelations: page.sharedRelations,
      alignedMetrics: page.alignedMetrics,
      hits: page.hits.map(
        ({
          revisionId,
          recordedAt,
          citation,
          originTaintJson,
          authorityRank,
          observation,
          from,
          relation,
          to,
          title,
          url,
          excerpt,
          historical,
          contested
        }) => ({
          revisionId,
          recordedAt,
          observation,
          from,
          relation,
          to,
          title,
          url,
          excerpt,
          historical,
          contested,
          provenance: { citation, originTaintJson, authorityRank }
        })
      )
    }
  }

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
