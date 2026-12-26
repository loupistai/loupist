import type { WorldEdge } from '../../../../../shared/loupist/world-query'
import type { WorldCanvasContext } from './world-canvas-primitives'
import type { WorldCanvasDrawInput } from './world-canvas-renderer'
import { clipLineToCardRect, edgeControlPoint, type WorldCamera } from './world-canvas-viewport'

export type EdgePillDescriptor = {
  edge: WorldEdge
  start: { x: number; y: number }
  ctrl: { x: number; y: number }
  end: { x: number; y: number }
  contested: boolean
  active: boolean
  direct: boolean
}

export type EdgeLayer = {
  zoom: number
  image?: { canvas: HTMLCanvasElement; camera: WorldCamera }
}

export function drawEdges(
  ctx: WorldCanvasContext,
  input: WorldCanvasDrawInput,
  focusNodeId: string | null,
  hasNeighbors: boolean,
  showAll: boolean,
  layer: { current: EdgeLayer | null } | null
): EdgePillDescriptor[] {
  const { width, height, dpr, camera } = input
  const margin = 96
  const w = width + 2 * margin
  const h = height + 2 * margin
  // Pad the overview so a pan only composites the last edge raster. Bound it to 32 MiB.
  if (
    !layer ||
    showAll ||
    input.hoveredItem ||
    input.selectedItem ||
    input.edges.length < 512 ||
    Math.ceil(w * dpr) * Math.ceil(h * dpr) > 8_388_608
  ) {
    return paintEdges(ctx, input, focusNodeId, hasNeighbors, showAll)
  }
  // A changing zoom needs a fresh drawing. Avoid forcing a synchronous bitmap readback.
  if (layer.current?.zoom !== camera.zoom) {
    layer.current = { zoom: camera.zoom, image: layer.current?.image }
    return paintEdges(ctx, input, focusNodeId, hasNeighbors, showAll)
  }
  let cached = layer.current.image
  if (
    !cached ||
    camera.zoom !== cached.camera.zoom ||
    Math.abs(camera.x - cached.camera.x) * camera.zoom > margin ||
    Math.abs(camera.y - cached.camera.y) * camera.zoom > margin
  ) {
    const canvas = cached?.canvas ?? ctx.canvas.ownerDocument.createElement('canvas')
    const surface = canvas.getContext('2d')
    if (!surface) {
      return paintEdges(ctx, input, focusNodeId, hasNeighbors, showAll)
    }
    if (!cached) {
      canvas.width = Math.ceil(w * dpr)
      canvas.height = Math.ceil(h * dpr)
    }
    surface.setTransform(dpr, 0, 0, dpr, 0, 0)
    surface.clearRect(0, 0, w, h)
    surface.translate(w / 2, h / 2)
    surface.scale(camera.zoom, camera.zoom)
    surface.translate(-camera.x, -camera.y)
    paintEdges(surface, { ...input, width: w, height: h }, focusNodeId, hasNeighbors, false)
    cached = { canvas, camera }
    layer.current.image = cached
  }
  ctx.drawImage(
    cached.canvas,
    cached.camera.x - w / 2 / camera.zoom,
    cached.camera.y - h / 2 / camera.zoom,
    cached.canvas.width / dpr / camera.zoom,
    cached.canvas.height / dpr / camera.zoom
  )
  return []
}

function paintEdges(
  ctx: WorldCanvasContext,
  input: WorldCanvasDrawInput,
  focusNodeId: string | null,
  hasNeighbors: boolean,
  showAll: boolean
): EdgePillDescriptor[] {
  const { edges } = input
  const edgePills: EdgePillDescriptor[] = []
  const batches = new Map<string, EdgeBatch>()
  for (const edge of edges) {
    const pill = queueEdge(batches, edge, input, focusNodeId)
    if (pill && (pill.active || (showAll && !hasNeighbors))) {
      edgePills.push(pill)
    }
  }
  drawEdgeBatches(ctx, batches, input, hasNeighbors)
  return edgePills
}

type EdgeBatch = { width: number; active: boolean; contested: boolean; edges: EdgePillDescriptor[] }

function queueEdge(
  batches: Map<string, EdgeBatch>,
  edge: WorldEdge,
  input: WorldCanvasDrawInput,
  focusNodeId: string | null
): EdgePillDescriptor | null {
  const fromPos = input.positions[edge.from]
  const toPos = input.positions[edge.to]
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
  const contested = edge.contestedCount > 0
  const baseW =
    edge.kind === 'meta' ? 1.3 + Math.min(2.4, Math.log2(edge.evidenceCount + 1) * 0.65) : 1.25
  const key = `${active}:${contested}:${baseW}`
  let batch = batches.get(key)
  if (!batch) {
    batch = { width: baseW, active, contested, edges: [] }
    batches.set(key, batch)
  }
  const pill = { edge, start, ctrl, end, contested, active, direct: selected || hovered }
  batch.edges.push(pill)
  return pill
}

function drawEdgeBatches(
  ctx: WorldCanvasContext,
  batches: Map<string, EdgeBatch>,
  { theme, camera }: WorldCanvasDrawInput,
  hasNeighbors: boolean
): void {
  ctx.save()
  const order = (batch: EdgeBatch) => Number(batch.active) * 2 + Number(batch.contested)
  for (const { width, active, contested, edges } of [...batches.values()].sort(
    (a, b) => order(a) - order(b)
  )) {
    ctx.globalAlpha = active ? 1 : hasNeighbors ? 0.5 : 0.9
    ctx.strokeStyle = contested ? theme.warning : active ? theme.edgeActiveStroke : theme.edgeStroke
    ctx.lineWidth = (active ? width + 0.75 : width) / Math.min(1, camera.zoom)
    ctx.setLineDash(contested ? [5, 4] : [])
    ctx.fillStyle = ctx.strokeStyle
    // Very long intersecting paths stall software rasterizers.
    const batchSize = 2
    for (let first = 0; first < edges.length; first += batchSize) {
      const stop = Math.min(first + batchSize, edges.length)
      ctx.beginPath()
      for (let i = first; i < stop; i++) {
        const { start, ctrl, end } = edges[i]
        ctx.moveTo(start.x, start.y)
        ctx.quadraticCurveTo(ctrl.x, ctrl.y, end.x, end.y)
      }
      ctx.stroke()
      ctx.beginPath()
      for (let i = first; i < stop; i++) {
        const { ctrl, end } = edges[i]
        const angle = Math.atan2(end.y - ctrl.y, end.x - ctrl.x)
        ctx.moveTo(end.x, end.y)
        ctx.lineTo(
          end.x - 7 * Math.cos(angle - Math.PI / 7),
          end.y - 7 * Math.sin(angle - Math.PI / 7)
        )
        ctx.lineTo(
          end.x - 7 * Math.cos(angle + Math.PI / 7),
          end.y - 7 * Math.sin(angle + Math.PI / 7)
        )
        ctx.closePath()
      }
      ctx.fill()
    }
  }
  ctx.restore()
}
