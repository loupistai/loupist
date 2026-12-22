import { SpatialGrid } from './world-spatial'
import type { Translate } from '@/i18n/use-translate'
import type { WorldEdge, WorldNode } from '../../../../../shared/loupist/world-query'
import type { WorldRole } from './world-canvas-roles'
import { collides, drawWorldNodeCard, type LabelBounds } from './world-canvas-card-painter'
import type { WorldLayoutPositions } from './world-canvas-layout-protocol'
import {
  roundedRectPath,
  truncateCanvasText,
  measureLabel,
  type WorldCanvasContext
} from './world-canvas-primitives'
import type { WorldCanvasTheme } from './world-canvas-theme'
import {
  clipLineToCardRect,
  computeWorldLod,
  edgeControlPoint,
  measureWorldCard,
  nodeOrbRadius,
  quadPoint,
  type WorldCamera,
  type WorldCardSize
} from './world-canvas-viewport'

export type WorldCanvasDrawInput = {
  width: number
  height: number
  dpr: number
  camera: WorldCamera
  theme: WorldCanvasTheme
  nodes: readonly WorldNode[]
  edges: readonly WorldEdge[]
  displayLabels: ReadonlyMap<string, string>
  positions: WorldLayoutPositions
  roles: ReadonlyMap<string, WorldRole>
  sizes: ReadonlyMap<string, WorldCardSize>
  curveOffsets: ReadonlyMap<string, number>
  selectedItem: { kind: 'node' | 'edge'; id: string } | null
  hoveredItem: { kind: 'node' | 'edge'; id: string } | null
  t: Translate
}

export type WorldLabelHit = LabelBounds & { kind: 'node' | 'edge'; id: string }

export function drawWorldCanvas(
  ctx: WorldCanvasContext,
  input: WorldCanvasDrawInput
): WorldLabelHit[] {
  const { width, height, dpr, camera, nodes, edges, positions, sizes } = input
  ctx.save()
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
  ctx.clearRect(0, 0, width, height)
  const lod = computeWorldLod(camera.zoom, edges.length)
  ctx.translate(width / 2, height / 2)
  ctx.scale(camera.zoom, camera.zoom)
  ctx.translate(-camera.x, -camera.y)

  const { focusNodeId, connectedNodes } = collectFocusNeighborhood(input)
  const hasNeighbors = connectedNodes.size > 1
  const edgePills: EdgePillDescriptor[] = []
  for (const edge of edges) {
    const pill = drawWorldEdge(ctx, edge, input, focusNodeId, hasNeighbors)
    if (pill && (pill.active || (lod.showAllEdgeLabels && !hasNeighbors))) {
      edgePills.push(pill)
    }
  }
  const hits: WorldLabelHit[] = []
  const placed = new SpatialGrid<LabelBounds>(96 / camera.zoom)
  const visible: WorldNode[] = []
  for (const node of nodes) {
    const pos = positions[node.id]
    if (
      pos &&
      Math.abs(pos.x - camera.x) <= width / 2 / camera.zoom + 64 &&
      Math.abs(pos.y - camera.y) <= height / 2 / camera.zoom + 64
    ) {
      visible.push(node)
      const r = nodeOrbRadius(sizes.get(node.id) ?? measureWorldCard(node))
      const box = { x: pos.x - r, y: pos.y - r, w: r * 2, h: r * 2 }
      placed.add(box, box)
    }
  }
  const priority = (n: WorldNode) =>
    n.id === focusNodeId ? 3 : connectedNodes.has(n.id) ? 2 : n.evidenceCount > 2 ? 1 : 0
  for (const node of visible.sort((a, b) => priority(b) - priority(a))) {
    const pos = positions[node.id]
    if (!pos) {
      continue
    }
    const dimmed = hasNeighbors && !connectedNodes.has(node.id)
    const index = placed.items.length
    drawWorldNodeCard(
      ctx,
      node,
      pos,
      sizes.get(node.id) ?? measureWorldCard(node),
      input,
      dimmed,
      placed
    )
    if (placed.items[index]) {
      hits.push({ ...placed.items[index], kind: 'node', id: node.id })
    }
  }
  drawEdgePills(ctx, edgePills, input, placed, hits)
  ctx.restore()
  return hits
}

type EdgePillDescriptor = {
  edge: WorldEdge
  start: { x: number; y: number }
  ctrl: { x: number; y: number }
  end: { x: number; y: number }
  contested: boolean
  active: boolean
  direct: boolean
}

function collectFocusNeighborhood(input: WorldCanvasDrawInput): {
  focusNodeId: string | null
  connectedNodes: Set<string>
} {
  const focus = input.hoveredItem ?? input.selectedItem
  const focusNodeId = focus?.kind === 'node' ? focus.id : null
  const focusEdgeId = focus?.kind === 'edge' ? focus.id : null
  const connectedNodes = new Set<string>()
  if (focusNodeId) {
    connectedNodes.add(focusNodeId)
    for (const edge of input.edges) {
      if (edge.from === focusNodeId) {
        connectedNodes.add(edge.to)
      }
      if (edge.to === focusNodeId) {
        connectedNodes.add(edge.from)
      }
    }
  } else if (focusEdgeId) {
    const edge = input.edges.find((candidate) => candidate.id === focusEdgeId)
    if (edge) {
      connectedNodes.add(edge.from)
      connectedNodes.add(edge.to)
    }
  }
  return { focusNodeId, connectedNodes }
}

function drawWorldEdge(
  ctx: WorldCanvasContext,
  edge: WorldEdge,
  input: WorldCanvasDrawInput,
  focusNodeId: string | null,
  hasNeighbors: boolean
): EdgePillDescriptor | null {
  const { fromPos, toPos } = {
    fromPos: input.positions[edge.from],
    toPos: input.positions[edge.to]
  }
  if (!fromPos || !toPos) {
    return null
  }
  const fromSize = input.sizes.get(edge.from) ?? { width: 32, height: 32, radius: 16 }
  const toSize = input.sizes.get(edge.to) ?? { width: 32, height: 32, radius: 16 }
  const ctrl = edgeControlPoint(fromPos, toPos, input.curveOffsets.get(edge.id) ?? 0)
  const { camera, width, height } = input
  const dx = (width / 2 + 116) / camera.zoom + 48,
    dy = (height / 2 + 16) / camera.zoom + 48
  if (
    Math.max(fromPos.x, toPos.x, ctrl.x) < camera.x - dx ||
    Math.min(fromPos.x, toPos.x, ctrl.x) > camera.x + dx ||
    Math.max(fromPos.y, toPos.y, ctrl.y) < camera.y - dy ||
    Math.min(fromPos.y, toPos.y, ctrl.y) > camera.y + dy
  ) {
    return null
  }
  const start = clipLineToCardRect(
    fromPos.x,
    fromPos.y,
    fromSize.width,
    fromSize.height,
    ctrl.x,
    ctrl.y
  )
  const end = clipLineToCardRect(toPos.x, toPos.y, toSize.width, toSize.height, ctrl.x, ctrl.y)

  const selected = input.selectedItem?.kind === 'edge' && input.selectedItem.id === edge.id
  const hovered = input.hoveredItem?.kind === 'edge' && input.hoveredItem.id === edge.id
  const touchesNode = focusNodeId !== null && (edge.from === focusNodeId || edge.to === focusNodeId)
  const active = selected || hovered || touchesNode
  const dimmed = hasNeighbors && !active
  const contested = edge.contestedCount > 0

  ctx.save()
  ctx.globalAlpha = dimmed ? 0.5 : active ? 1 : 0.9
  ctx.strokeStyle = contested
    ? input.theme.warning
    : active
      ? input.theme.edgeActiveStroke
      : input.theme.edgeStroke
  const baseW =
    edge.kind === 'meta' ? 1.3 + Math.min(2.4, Math.log2(edge.evidenceCount + 1) * 0.65) : 1.25
  ctx.lineWidth = (active ? baseW + 0.75 : baseW) / Math.min(1, input.camera.zoom)
  if (contested) {
    ctx.setLineDash([5, 4])
  }
  ctx.beginPath()
  ctx.moveTo(start.x, start.y)
  ctx.quadraticCurveTo(ctrl.x, ctrl.y, end.x, end.y)
  ctx.stroke()
  ctx.setLineDash([])

  const angle = Math.atan2(end.y - ctrl.y, end.x - ctrl.x)
  ctx.fillStyle = ctx.strokeStyle
  ctx.beginPath()
  ctx.moveTo(end.x, end.y)
  ctx.lineTo(end.x - 7 * Math.cos(angle - Math.PI / 7), end.y - 7 * Math.sin(angle - Math.PI / 7))
  ctx.lineTo(end.x - 7 * Math.cos(angle + Math.PI / 7), end.y - 7 * Math.sin(angle + Math.PI / 7))
  ctx.closePath()
  ctx.fill()

  ctx.restore()
  return dimmed ? null : { edge, start, ctrl, end, contested, active, direct: selected || hovered }
}

function drawEdgePills(
  ctx: WorldCanvasContext,
  pills: EdgePillDescriptor[],
  input: WorldCanvasDrawInput,
  placed: SpatialGrid<LabelBounds>,
  hits: WorldLabelHit[]
): void {
  const { theme, camera } = input
  const scale = 1 / camera.zoom
  ctx.save()
  ctx.scale(scale, scale)
  ctx.font = `500 11px ${theme.fontSans}`
  ctx.textAlign = 'center'
  ctx.textBaseline = 'middle'
  for (const pill of pills.sort((a, b) => Number(b.direct) - Number(a.direct))) {
    const { edge, start, ctrl, end, contested, active, direct } = pill
    const relation = edge.label.replaceAll('_', ' ')
    const title = edge.kind === 'meta' ? `${relation} · ${edge.evidenceCount}` : relation
    const label = truncateCanvasText(ctx, title, direct ? 210 : 120)
    const w = Math.ceil(measureLabel(ctx, label)) + 14
    const h = 20
    for (const t of [0.5, 0.38, 0.62, 0.26, 0.74]) {
      const point = quadPoint(start, ctrl, end, t)
      const rect = {
        x: point.x - (w * scale) / 2,
        y: point.y - (h * scale) / 2,
        w: w * scale,
        h: h * scale
      }
      if (collides(rect, placed)) {
        continue
      }
      placed.add(rect, rect)
      hits.push({ ...rect, kind: 'edge', id: edge.id })
      const x = Math.round(rect.x / scale) + 0.5
      const y = Math.round(rect.y / scale) + 0.5
      roundedRectPath(ctx, x, y, w, h, h / 2)
      ctx.fillStyle = active ? theme.card : theme.background
      ctx.fill()
      ctx.strokeStyle = contested ? theme.warningBorder : active ? theme.borderStrong : theme.border
      ctx.lineWidth = 1
      ctx.stroke()
      ctx.fillStyle = contested
        ? theme.warningText
        : active
          ? theme.foreground
          : theme.mutedForeground
      ctx.fillText(label, x + w / 2, y + h / 2 + 0.5)
      break
    }
  }
  ctx.restore()
}
