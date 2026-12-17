export type WorldLayoutAlgorithm = 'forceatlas2' | 'dagre'

export type WorldLayoutNodeInput = {
  id: string
  kind: 'entity' | 'supernode'
  width: number
  height: number
  weight: number
  communityId: string
}

export type WorldLayoutEdgeInput = {
  id: string
  from: string
  to: string
  weight: number
}

export type WorldLayoutRequest = {
  token: number
  aspect?: number
  algorithm: WorldLayoutAlgorithm
  nodes: WorldLayoutNodeInput[]
  edges: WorldLayoutEdgeInput[]
}

export type WorldLayoutPositions = Record<string, { x: number; y: number }>

export type WorldLayoutResponse =
  | {
      token: number
      ok: true
      positions: WorldLayoutPositions
      algorithm: WorldLayoutAlgorithm
      elapsedMs: number
    }
  | {
      token: number
      ok: false
      error: string
    }

/** Chooses dagre for structured path/lens traces and ForceAtlas2 for organic World graphs. */
export function chooseLayoutAlgorithm(
  mode: 'search' | 'neighborhood' | 'ppr' | 'paths' | 'compare',
  nodes: readonly WorldLayoutNodeInput[],
  _edges: readonly WorldLayoutEdgeInput[]
): WorldLayoutAlgorithm {
  if ((mode === 'paths' || mode === 'compare') && nodes.length > 1) {
    return 'dagre'
  }
  return 'forceatlas2'
}

/** Deterministic topology cache key independent of labels or visual selection state. */
export function layoutTopologySignature(
  algorithm: WorldLayoutAlgorithm,
  nodes: readonly WorldLayoutNodeInput[],
  edges: readonly WorldLayoutEdgeInput[]
): string {
  const nodeKey = [...nodes]
    .map((node) => `${node.id}:${node.width}x${node.height}:${node.communityId}`)
    .sort()
    .join('|')
  const edgeKey = [...edges]
    .map((edge) => `${edge.from}>${edge.to}:${edge.weight}`)
    .sort()
    .join('|')
  return `${algorithm}::${nodeKey}::${edgeKey}`
}

/** Synchronous, deterministic, non-overlapping initial/fallback layout. */
export function computePresetLayout(
  nodes: readonly WorldLayoutNodeInput[],
  edges: readonly WorldLayoutEdgeInput[],
  algorithm: WorldLayoutAlgorithm
): WorldLayoutPositions {
  if (nodes.length === 0) {
    return {}
  }
  if (nodes.length === 1) {
    return { [nodes[0].id]: { x: 0, y: 0 } }
  }
  if (algorithm === 'dagre') {
    return computeLayeredPreset(nodes, edges)
  }
  return computeSpiralClusterPreset(nodes)
}

function computeLayeredPreset(
  nodes: readonly WorldLayoutNodeInput[],
  edges: readonly WorldLayoutEdgeInput[]
): WorldLayoutPositions {
  const outgoing = new Map<string, string[]>()
  const inDegree = new Map<string, number>()
  for (const node of nodes) {
    outgoing.set(node.id, [])
    inDegree.set(node.id, 0)
  }
  for (const edge of edges) {
    if (edge.from !== edge.to && outgoing.has(edge.from) && inDegree.has(edge.to)) {
      outgoing.get(edge.from)?.push(edge.to)
      inDegree.set(edge.to, (inDegree.get(edge.to) ?? 0) + 1)
    }
  }
  const layer = new Map<string, number>()
  const queue: string[] = []
  for (const node of nodes) {
    if ((inDegree.get(node.id) ?? 0) === 0) {
      layer.set(node.id, 0)
      queue.push(node.id)
    }
  }
  if (queue.length === 0) {
    layer.set(nodes[0].id, 0)
    queue.push(nodes[0].id)
  }
  let cursor = 0
  while (cursor < queue.length) {
    const id = queue[cursor++]
    const currentLayer = layer.get(id) ?? 0
    for (const next of outgoing.get(id) ?? []) {
      if (!layer.has(next)) {
        layer.set(next, currentLayer + 1)
        queue.push(next)
      }
    }
  }
  for (const node of nodes) {
    if (!layer.has(node.id)) {
      layer.set(node.id, 0)
    }
  }
  const columns = new Map<number, WorldLayoutNodeInput[]>()
  for (const node of nodes) {
    const col = layer.get(node.id) ?? 0
    const bucket = columns.get(col) ?? []
    bucket.push(node)
    columns.set(col, bucket)
  }
  const positions: WorldLayoutPositions = {}
  const sortedCols = [...columns.keys()].sort((a, b) => a - b)
  const colGap = 310
  for (const col of sortedCols) {
    const bucket = columns.get(col) ?? []
    const rowGap = 132
    const x = (col - (sortedCols.length - 1) / 2) * colGap
    for (let i = 0; i < bucket.length; i += 1) {
      const y = (i - (bucket.length - 1) / 2) * rowGap
      positions[bucket[i].id] = { x, y }
    }
  }
  return positions
}

function computeSpiralClusterPreset(nodes: readonly WorldLayoutNodeInput[]): WorldLayoutPositions {
  const ordered = [...nodes].sort(
    (a, b) =>
      b.weight - a.weight || a.communityId.localeCompare(b.communityId) || a.id.localeCompare(b.id)
  )
  const positions: WorldLayoutPositions = {}
  const goldenAngle = Math.PI * (3 - Math.sqrt(5))
  const stepRadius = 82
  for (let i = 0; i < ordered.length; i += 1) {
    const angle = i * goldenAngle
    const radius = i === 0 ? 0 : stepRadius * Math.sqrt(i + 0.45)
    positions[ordered[i].id] = {
      x: Math.cos(angle) * radius * 1.2,
      y: Math.sin(angle) * radius * 0.92
    }
  }
  return positions
}
