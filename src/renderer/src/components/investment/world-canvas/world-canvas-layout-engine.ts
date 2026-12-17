import { connectedComponents, packComponents } from './world-canvas-components'
import dagre from '@dagrejs/dagre'
import Graph from 'graphology'
import forceAtlas2 from 'graphology-layout-forceatlas2'
import {
  computePresetLayout,
  type WorldLayoutNodeInput,
  type WorldLayoutPositions,
  type WorldLayoutRequest
} from './world-canvas-layout-protocol'

/** Computes deterministic, non-overlapping node coordinates for the requested graph topology. */
export function computeWorldLayout(request: WorldLayoutRequest): WorldLayoutPositions {
  const { algorithm, nodes, edges } = request
  if (nodes.length === 0) {
    return {}
  }
  if (algorithm === 'dagre') {
    return centerPositions(runDagreLayout(nodes, edges))
  }
  // Unconnected components have no attractive forces between them.
  const groups = connectedComponents(request)
  const positions: WorldLayoutPositions = {}
  for (const group of groups) {
    if (group.nodes.length === 1) {
      positions[group.nodes[0].id] = { x: 0, y: 0 }
    } else {
      Object.assign(positions, runForceAtlas2Layout(group.nodes, group.edges, nodes.length))
    }
  }
  if (groups.length > 1) {
    packComponents(groups, positions, request.aspect ?? 1.5)
  }
  return centerPositions(positions)
}

function runDagreLayout(
  nodes: readonly WorldLayoutNodeInput[],
  edges: WorldLayoutRequest['edges']
): WorldLayoutPositions {
  const g = new dagre.graphlib.Graph({ multigraph: false, compound: false })
  g.setGraph({ rankdir: 'LR', nodesep: 68, ranksep: 124, marginx: 44, marginy: 44 })
  g.setDefaultEdgeLabel(() => ({}))

  const nodeIds = new Set<string>()
  for (const node of nodes) {
    nodeIds.add(node.id)
    g.setNode(node.id, { width: node.width + 64, height: node.height + 38 })
  }
  const edgeWeights = new Map<string, { from: string; to: string; weight: number }>()
  for (const edge of edges) {
    if (edge.from === edge.to || !nodeIds.has(edge.from) || !nodeIds.has(edge.to)) {
      continue
    }
    const key = `${edge.from}\0${edge.to}`
    const prev = edgeWeights.get(key)
    if (!prev || edge.weight > prev.weight) {
      edgeWeights.set(key, { from: edge.from, to: edge.to, weight: edge.weight })
    }
  }
  for (const edge of edgeWeights.values()) {
    g.setEdge(edge.from, edge.to, { weight: Math.max(1, edge.weight) })
  }
  dagre.layout(g)

  const positions: WorldLayoutPositions = {}
  for (const node of nodes) {
    const placed = g.node(node.id)
    positions[node.id] = {
      x: Number.isFinite(placed?.x) ? placed.x : 0,
      y: Number.isFinite(placed?.y) ? placed.y : 0
    }
  }
  resolveOrbOverlaps(nodes, positions)
  return positions
}

function runForceAtlas2Layout(
  nodes: readonly WorldLayoutNodeInput[],
  edges: WorldLayoutRequest['edges'],
  totalNodes: number
): WorldLayoutPositions {
  const seeded = computePresetLayout(nodes, edges, 'forceatlas2')
  const graph = new Graph({ multi: true, type: 'directed', allowSelfLoops: false })
  for (const node of nodes) {
    const seed = seeded[node.id] ?? { x: 0, y: 0 }
    graph.addNode(node.id, {
      x: seed.x,
      y: seed.y,
      size: Math.max(node.width, node.height) / 10
    })
  }
  for (const edge of edges) {
    graph.addEdge(edge.from, edge.to, { weight: Math.max(1, edge.weight) })
  }

  const inferred = forceAtlas2.inferSettings(graph)
  const iterations = nodes.length > 90 ? 70 : 110
  forceAtlas2.assign(graph, {
    iterations,
    getEdgeWeight: 'weight',
    settings: {
      ...inferred,
      gravity: 0.82,
      scalingRatio: nodes.length <= 24 ? 8.5 : Math.max(inferred.scalingRatio ?? 10, 14),
      strongGravityMode: false,
      barnesHutOptimize: nodes.length > 48,
      adjustSizes: false
    }
  })

  const positions: WorldLayoutPositions = {}
  for (const node of nodes) {
    const x = Number(graph.getNodeAttribute(node.id, 'x'))
    const y = Number(graph.getNodeAttribute(node.id, 'y'))
    const fallback = seeded[node.id] ?? { x: 0, y: 0 }
    positions[node.id] = {
      x: Number.isFinite(x) ? x : fallback.x,
      y: Number.isFinite(y) ? y : fallback.y
    }
  }

  // Preserve spring geometry before separating labels. A fixed scale can crush whole clusters.
  const lengths = edges
    .flatMap(({ from, to }) => {
      const a = positions[from]
      const b = positions[to]
      return a && b ? [Math.hypot(a.x - b.x, a.y - b.y)] : []
    })
    .sort((a, b) => a - b)
  const typical = lengths[Math.floor(lengths.length / 2)]
  const scaleFactor = typical ? (totalNodes <= 24 ? 135 : 95) / typical : 1
  const extent = (axis: 'x' | 'y') => {
    const values = nodes.map(({ id }) => positions[id][axis])
    return Math.max(...values) - Math.min(...values)
  }
  const rotate = extent('y') > extent('x') * 1.25
  for (const { id } of nodes) {
    const { x, y } = positions[id]
    positions[id] = rotate
      ? { x: y * scaleFactor * 1.15, y: -x * scaleFactor * 1.75 }
      : { x: x * scaleFactor * 1.4, y: y * scaleFactor }
  }
  resolveOrbOverlaps(nodes, positions, totalNodes)
  return positions
}

// Radial circle-circle separation leaves headroom for floating Korean/CJK labels and edge pills.
function resolveOrbOverlaps(
  nodes: readonly WorldLayoutNodeInput[],
  positions: WorldLayoutPositions,
  totalNodes = nodes.length
): void {
  const sorted = [...nodes].sort((a, b) => a.id.localeCompare(b.id))
  const gap = totalNodes <= 16 ? 135 : totalNodes <= 32 ? 100 : 68
  for (let pass = 0; pass < 24; pass += 1) {
    let moved = false
    for (let i = 0; i < sorted.length; i += 1) {
      const a = sorted[i]
      const posA = positions[a.id]
      const rA = Math.max(a.width, a.height) / 2
      for (let j = i + 1; j < sorted.length; j += 1) {
        const b = sorted[j]
        const posB = positions[b.id]
        const rB = Math.max(b.width, b.height) / 2
        const padding = a.kind === 'supernode' || b.kind === 'supernode' ? Math.max(96, gap) : gap
        const dx = posB.x - posA.x
        const dy = posB.y - posA.y
        const dist = Math.hypot(dx, dy)
        const minDist = rA + rB + padding * (1 + (0.3 * Math.abs(dx)) / (dist || 1))
        if (dist < minDist) {
          moved = true
          const angle = dist > 0.001 ? Math.atan2(dy, dx) : (i + j) * 1.618
          const push = (minDist - dist) / 2 + 0.5
          posA.x -= Math.cos(angle) * push
          posA.y -= Math.sin(angle) * push
          posB.x += Math.cos(angle) * push
          posB.y += Math.sin(angle) * push
        }
      }
    }
    if (!moved) {
      break
    }
  }
}

function centerPositions(positions: WorldLayoutPositions): WorldLayoutPositions {
  const entries = Object.entries(positions)
  if (entries.length === 0) {
    return positions
  }
  let minX = Infinity
  let maxX = -Infinity
  let minY = Infinity
  let maxY = -Infinity
  for (const [, pos] of entries) {
    if (pos.x < minX) {
      minX = pos.x
    }
    if (pos.x > maxX) {
      maxX = pos.x
    }
    if (pos.y < minY) {
      minY = pos.y
    }
    if (pos.y > maxY) {
      maxY = pos.y
    }
  }
  const cx = (minX + maxX) / 2
  const cy = (minY + maxY) / 2
  const centered: WorldLayoutPositions = {}
  for (const [id, pos] of entries) {
    centered[id] = { x: pos.x - cx, y: pos.y - cy }
  }
  return centered
}
