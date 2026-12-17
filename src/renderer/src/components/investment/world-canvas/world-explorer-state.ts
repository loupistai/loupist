import type { WorldNode, WorldPage, WorldQuery } from '../../../../../shared/loupist/world-query'

export type WorldSearchMode = 'ppr' | 'neighborhood'
export type WorldTimeSlice = 'latest' | '7d' | '30d' | '90d' | '1y' | 'custom'
export type WorldSelection = { kind: 'node'; id: string } | { kind: 'edge'; id: string }

export type WorldExplorerState = {
  searchText: string
  searchMode: WorldSearchMode
  pathsOpen: boolean
  activePath: { from: string; to: string } | null
  community: { communityId: string; label: string } | null
  focusEntity: { id: string; label: string } | null
  timeSlice: WorldTimeSlice
  customAsOfDate: string
  contestedOnly: boolean
  selection: WorldSelection | null
}

export const INITIAL_WORLD_EXPLORER_STATE: WorldExplorerState = {
  searchText: '',
  searchMode: 'ppr',
  pathsOpen: false,
  activePath: null,
  community: null,
  focusEntity: null,
  timeSlice: 'latest',
  customAsOfDate: '',
  contestedOnly: false,
  selection: null
}

export type WorldExplorerAction =
  | { type: 'setSearchText'; text: string }
  | { type: 'setSearchMode'; mode: WorldSearchMode }
  | { type: 'togglePaths'; open?: boolean }
  | { type: 'runPathQuery'; from: string; to: string }
  | { type: 'drillDownCommunity'; communityId: string; label: string }
  | { type: 'exitCommunity' }
  | { type: 'focusEntity'; id: string; label: string }
  | { type: 'clearFocusEntity' }
  | { type: 'setTimeSlice'; timeSlice: WorldTimeSlice }
  | { type: 'setCustomAsOfDate'; date: string }
  | { type: 'toggleContestedOnly'; contestedOnly?: boolean }
  | { type: 'selectItem'; selection: WorldSelection | null }
  | { type: 'resetFilters' }

export function worldExplorerReducer(
  state: WorldExplorerState,
  action: WorldExplorerAction
): WorldExplorerState {
  switch (action.type) {
    case 'setSearchText':
      return {
        ...state,
        searchText: action.text,
        selection: null,
        pathsOpen: false,
        activePath: null,
        focusEntity: null
      }
    case 'setSearchMode':
      return { ...state, searchMode: action.mode }
    case 'togglePaths': {
      const open = action.open ?? !state.pathsOpen
      return {
        ...state,
        pathsOpen: open,
        activePath: null,
        selection: state.activePath ? null : state.selection
      }
    }
    case 'runPathQuery':
      return {
        ...state,
        pathsOpen: true,
        activePath: { from: action.from, to: action.to },
        searchText: '',
        community: null,
        focusEntity: null,
        selection: null
      }
    case 'drillDownCommunity':
      return {
        ...state,
        community: { communityId: action.communityId, label: action.label },
        focusEntity: null,
        pathsOpen: false,
        activePath: null,
        selection: null
      }
    case 'exitCommunity':
      return {
        ...state,
        community: null,
        focusEntity: null,
        selection: null
      }
    case 'focusEntity':
      return {
        ...state,
        focusEntity: { id: action.id, label: action.label },
        community: null,
        searchText: '',
        pathsOpen: false,
        activePath: null,
        selection: { kind: 'node', id: action.id }
      }
    case 'clearFocusEntity':
      return { ...state, focusEntity: null, selection: null }
    case 'setTimeSlice':
      return {
        ...state,
        timeSlice: action.timeSlice,
        selection: null
      }
    case 'setCustomAsOfDate':
      return {
        ...state,
        timeSlice: 'custom',
        customAsOfDate: action.date,
        selection: null
      }
    case 'toggleContestedOnly':
      return {
        ...state,
        contestedOnly: action.contestedOnly ?? !state.contestedOnly,
        selection: null
      }
    case 'selectItem':
      return { ...state, selection: action.selection }
    case 'resetFilters':
      return {
        ...INITIAL_WORLD_EXPLORER_STATE,
        searchMode: state.searchMode
      }
  }
}

const SLICE_DAYS: Record<Exclude<WorldTimeSlice, 'latest' | 'custom'>, number> = {
  '7d': 7,
  '30d': 30,
  '90d': 90,
  '1y': 365
}

/** Formats the active time-slice preset into a strict RFC3339 timestamp with Z offset. */
export function computeAsOfIso(
  timeSlice: WorldTimeSlice,
  customAsOfDate: string,
  now = new Date()
): string | undefined {
  if (timeSlice === 'latest') {
    return undefined
  }
  if (timeSlice === 'custom') {
    const trimmed = customAsOfDate.trim()
    if (!/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) {
      return undefined
    }
    const parsed = new Date(`${trimmed}T23:59:59Z`)
    return Number.isFinite(parsed.getTime()) ? `${trimmed}T23:59:59Z` : undefined
  }
  const days = SLICE_DAYS[timeSlice]
  const target = new Date(now.getTime() - days * 86_400_000)
  return target.toISOString().replace(/\.\d{3}Z$/, 'Z')
}

function sanitizeRpcText(raw: string): string | undefined {
  const cleaned = raw
    .replace(/[\p{Cc}\p{Cf}]/gu, '')
    .trim()
    .slice(0, 512)
  return cleaned.length > 0 ? cleaned : undefined
}

/** Builds a Zod-valid `WorldQuery` request from explorer UI state. */
export function buildWorldQueryRequest(
  state: WorldExplorerState,
  options?: { cursor?: number; generation?: number; now?: Date }
): WorldQuery {
  const asOf = computeAsOfIso(state.timeSlice, state.customAsOfDate, options?.now)
  const cursor = options?.cursor
  const generation =
    cursor !== undefined && options?.generation && options.generation > 0
      ? options.generation
      : undefined
  const base = {
    limit: 150,
    ...(asOf ? { asOf } : {}),
    ...(cursor !== undefined ? { cursor } : {}),
    ...(generation !== undefined ? { generation } : {})
  }

  if (state.activePath) {
    const from = sanitizeRpcText(state.activePath.from)
    const to = sanitizeRpcText(state.activePath.to)
    if (from && to) {
      return { ...base, mode: 'paths', from, to, hops: 4 }
    }
  }

  const query = sanitizeRpcText(state.searchText)
  if (state.community) {
    return {
      ...base,
      mode: 'neighborhood',
      communityId: state.community.communityId,
      ...(query ? { query } : {})
    }
  }

  if (state.focusEntity) {
    return {
      ...base,
      mode: 'neighborhood',
      from: state.focusEntity.id,
      hops: 2,
      ...(query ? { query } : {})
    }
  }

  if (query) {
    return {
      ...base,
      mode: state.searchMode,
      query,
      hops: state.searchMode === 'ppr' ? 3 : 1
    }
  }

  return { ...base, mode: 'neighborhood' }
}

export function hasActiveWorldFilters(state: WorldExplorerState): boolean {
  return Boolean(
    state.searchText.trim() ||
    state.activePath ||
    state.community ||
    state.focusEntity ||
    state.timeSlice !== 'latest' ||
    state.contestedOnly
  )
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
