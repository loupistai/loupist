import {
  WORLD_CANVAS_PAGE_MAX_NODES,
  WORLD_CANVAS_PAGE_MAX_EDGES,
  type WorldNode,
  type WorldPage,
  type WorldQuery
} from '../../../../../shared/loupist/world-query'
import type { WorldSelection } from './world-explorer-state'

export type WorldWindow = { page: WorldPage; start: number; depth: number }

export function appendWorldPage(window: WorldWindow, next: WorldPage, cursor: number): WorldWindow {
  const { page: base } = window
  const seenNodes = new Set(base.nodes.map((node) => node.id))
  const seenEdges = new Set(base.edges.map((edge) => edge.id))
  const seenHits = new Set(base.hits.map((hit) => hit.revisionId))
  const nodes = [...base.nodes, ...next.nodes.filter((n) => !seenNodes.has(n.id))]
  const edges = [...base.edges, ...next.edges.filter((e) => !seenEdges.has(e.id))]
  // Advance a whole window when the combined canvas would exceed its primitive budget.
  if (
    nodes.length > WORLD_CANVAS_PAGE_MAX_NODES ||
    edges.length > WORLD_CANVAS_PAGE_MAX_EDGES ||
    base.collapsed !== next.collapsed
  ) {
    return { page: next, start: cursor, depth: 1 }
  }
  const hits = [...base.hits, ...next.hits.filter((h) => !seenHits.has(h.revisionId))]
  return { page: { ...next, nodes, edges, hits }, start: window.start, depth: window.depth + 1 }
}

// Keep the displayed window until all its pages have been read at the new generation.
export async function readWorldWindow(
  read: (page: Pick<WorldQuery, 'cursor' | 'generation'>) => Promise<WorldPage>,
  current: () => boolean,
  previous?: WorldWindow
): Promise<WorldWindow> {
  const start = previous?.start ?? 0
  const first = await read(start ? { cursor: start } : {})
  if (start && current() && (!first.nodes.length || previous?.page.collapsed !== first.collapsed)) {
    return { page: await read({}), start: 0, depth: 1 }
  }
  let window = { page: first, start, depth: 1 }
  for (let i = 1; current() && i < (previous?.depth ?? 1); i++) {
    const { page } = window
    const cursor = page.canvas ? page.canvas.cursor : page.cursor
    if (cursor === null) {
      break
    }
    const next = await read({ cursor, generation: first.generation })
    if (next.generation !== first.generation) {
      break
    }
    window = appendWorldPage(window, next, cursor)
  }
  return window
}

/** Applies the client-side contested-only filter while keeping edge endpoints intact. */
export function filterWorldPage(page: WorldPage, contestedOnly: boolean): WorldPage {
  if (!contestedOnly) {
    return page
  }
  const contestedEdges = page.edges.filter((edge) => edge.contestedCount > 0)
  const endpointIds = new Set<string>()
  for (const edge of contestedEdges) {
    endpointIds.add(edge.from)
    endpointIds.add(edge.to)
  }
  const nodes = page.nodes.filter((node) => node.contestedCount > 0 || endpointIds.has(node.id))
  const visibleNodeIds = new Set(nodes.map((node) => node.id))
  const edges = contestedEdges.filter(
    (edge) => visibleNodeIds.has(edge.from) && visibleNodeIds.has(edge.to)
  )
  const hits = page.hits.filter((hit) => hit.contested)
  return {
    ...page,
    nodes,
    edges,
    hits
  }
}

export function buildWorldDetailQuery(
  page: WorldPage,
  selection: WorldSelection
): WorldQuery | null {
  const incomplete = (node: WorldNode) => {
    const present = page.hits.filter((hit) =>
      node.kind === 'entity'
        ? hit.fromId === node.id || hit.toId === node.id
        : node.citations.some((c) => c.revisionId === hit.revisionId)
    )
    return (
      present.length <
      (node.kind === 'entity' ? node.evidenceCount : Math.min(3, node.evidenceCount))
    )
  }
  if (selection.kind === 'node') {
    const node = page.nodes.find((item) => item.id === selection.id)
    if (!node || !incomplete(node)) {
      return null
    }
    return node.kind === 'supernode'
      ? { mode: 'neighborhood', communityId: node.communityId, limit: 40 }
      : { mode: 'neighborhood', from: node.id, hops: 1, limit: 150 }
  }
  const edge = page.edges.find((item) => item.id === selection.id)
  if (!edge) {
    return null
  }
  // Page both endpoints' facts independently of the graph, including their figures.
  if (edge.kind === 'relation') {
    const needsDetails = page.nodes.some(
      (node) => (node.id === edge.from || node.id === edge.to) && incomplete(node)
    )
    return needsDetails ? { mode: 'compare', from: edge.from, to: edge.to, limit: 150 } : null
  }
  // Cluster links carry community IDs, so resolve their cited revisions directly.
  const missing = edge.citations.filter(
    (c) => !page.hits.some((hit) => hit.revisionId === c.revisionId)
  )
  return missing.length
    ? { mode: 'search', query: missing.map((c) => c.revisionId).join(' '), limit: 150 }
    : null
}
