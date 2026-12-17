import type {
  WorldLayoutNodeInput,
  WorldLayoutPositions,
  WorldLayoutRequest
} from './world-canvas-layout-protocol'

type Component = Pick<WorldLayoutRequest, 'nodes' | 'edges'>

export function connectedComponents({ nodes, edges }: Component): Component[] {
  const neighbors = new Map(nodes.map(({ id }) => [id, new Set<string>()]))
  for (const { from, to } of edges) {
    if (from !== to && neighbors.has(from) && neighbors.has(to)) {
      neighbors.get(from)?.add(to)
      neighbors.get(to)?.add(from)
    }
  }
  const membership = new Map<string, Component>()
  const groups: Component[] = []
  for (const node of nodes) {
    let group = membership.get(node.id)
    if (!group) {
      group = { nodes: [], edges: [] }
      groups.push(group)
      const pending = new Set([node.id])
      for (const id of pending) {
        membership.set(id, group)
        neighbors.get(id)?.forEach((neighbor) => pending.add(neighbor))
      }
    }
    group.nodes.push(node)
  }
  for (const edge of edges) {
    const group = membership.get(edge.from)
    if (edge.from !== edge.to && group && group === membership.get(edge.to)) {
      group.edges.push(edge)
    }
  }
  return groups
}

function bounds(nodes: WorldLayoutNodeInput[], positions: WorldLayoutPositions) {
  let left = Infinity,
    top = Infinity,
    right = -Infinity,
    bottom = -Infinity
  for (const { id, width, height } of nodes) {
    const { x, y } = positions[id]
    left = Math.min(left, x - width / 2)
    top = Math.min(top, y - height / 2)
    right = Math.max(right, x + width / 2)
    bottom = Math.max(bottom, y + height / 2)
  }
  return { nodes, left, top, width: right - left + 96, height: bottom - top + 76 }
}

type Box = ReturnType<typeof bounds>

function shelves(boxes: Box[], maxWidth: number) {
  const rows: { width: number; height: number; boxes: Box[] }[] = []
  for (const box of boxes) {
    let row = rows.find((r) => r.width + box.width <= maxWidth)
    if (!row) {
      row = { width: 0, height: box.height, boxes: [] }
      rows.push(row)
    }
    row.width += box.width
    row.boxes.push(box)
  }
  return rows
}

// Choose the arrangement that leaves the most room for labels at the actual viewport aspect.
export function packComponents(
  groups: Component[],
  positions: WorldLayoutPositions,
  aspect: number
): void {
  const boxes = groups
    .map(({ nodes }) => bounds(nodes, positions))
    .sort((a, b) => b.height - a.height || b.width - a.width)
  const ideal = Math.sqrt(boxes.reduce((area, b) => area + b.width * b.height, 0) * aspect)
  let best = Infinity
  let rows: ReturnType<typeof shelves> = []
  for (let i = 0; i <= 12; i++) {
    const candidate = shelves(boxes, ideal * (0.9 + i * 0.05))
    const width = Math.max(...candidate.map((row) => row.width))
    const height = candidate.reduce((sum, row) => sum + row.height, 0)
    const span = Math.max(width / aspect, height)
    if (span < best) {
      best = span
      rows = candidate
    }
  }
  let y = 0
  for (const row of rows) {
    let x = -row.width / 2
    for (const box of row.boxes) {
      for (const { id } of box.nodes) {
        positions[id].x += x - box.left
        positions[id].y += y - box.top + (row.height - box.height) / 2
      }
      x += box.width
    }
    y += row.height
  }
}
