import { useInvestmentVisible } from '../investment-visibility'
import { indexEdges, indexNodes } from './world-spatial'
import { useLayoutEffect, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { Translate } from '@/i18n/use-translate'
import type { WorldPage } from '../../../../../shared/loupist/world-query'
import { WorldCanvasLayoutClient } from './world-canvas-layout-client'
import { chooseLayoutAlgorithm } from './world-canvas-layout-protocol'
import { nextWorldLayout } from './world-canvas-layout-state'
import { worldNodeRoles } from './world-canvas-roles'
import type { EdgeLayer } from './world-canvas-edges'
import { drawWorldCanvas, type WorldLabelHit } from './world-canvas-renderer'
import { readWorldCanvasTheme, type WorldCanvasTheme } from './world-canvas-theme'
import {
  computeEdgeCurveOffsets,
  fitCameraToNodes,
  measureWorldCard,
  type WorldCamera
} from './world-canvas-viewport'
import type { WorldSelection } from './world-explorer-state'

export function useWorldCanvasController(args: {
  containerRef: React.RefObject<HTMLDivElement | null>
  canvasRef: React.RefObject<HTMLCanvasElement | null>
  page: WorldPage
  view: string
  mode: 'search' | 'neighborhood' | 'ppr' | 'paths' | 'compare'
  displayLabels: ReadonlyMap<string, string>
  selection: WorldSelection | null
  t: Translate
}) {
  const { containerRef, canvasRef, page, view, mode, displayLabels, selection, t } = args
  const visible = useInvestmentVisible()
  const hovered = useRef<WorldSelection | null>(null)
  const cameraRef = useRef<WorldCamera>({ x: 0, y: 0, zoom: 1 })
  const manual = useRef<string | null>(null)
  const zoomLabel = useRef<HTMLSpanElement>(null)
  const edgeLayer = useRef<EdgeLayer | null>(null)
  const layoutClientRef = useRef<WorldCanvasLayoutClient | null>(null)
  const labelHits = useRef<WorldLabelHit[]>([])
  const roles = useMemo(() => worldNodeRoles(page), [page])
  const rafRef = useRef<number | null>(null)

  const [viewport, setViewport] = useState({ width: 0, height: 0, dpr: 1 })
  const [theme, setTheme] = useState<WorldCanvasTheme | null>(null)
  const cardSizes = useMemo(() => {
    const map = new Map<string, ReturnType<typeof measureWorldCard>>()
    for (const node of page.nodes) {
      map.set(node.id, measureWorldCard(node))
    }
    return map
  }, [page.nodes])

  const layoutInputs = useMemo(() => {
    const nodes = page.nodes.map((node) => {
      const size = cardSizes.get(node.id) ?? measureWorldCard(node)
      return {
        id: node.id,
        kind: node.kind,
        width: size.width,
        height: size.height,
        weight: node.evidenceCount + 1,
        communityId: node.communityId
      }
    })
    const edges = page.edges.map((edge) => ({
      id: edge.id,
      from: edge.from,
      to: edge.to,
      weight: edge.evidenceCount + 1
    }))
    const algorithm = chooseLayoutAlgorithm(mode, nodes, edges)
    return { algorithm, nodes, edges, view }
  }, [cardSizes, mode, page.edges, page.nodes, view])

  const aspect = !viewport.height
    ? 1
    : Math.max(0.25, Math.round((4 * viewport.width) / viewport.height) / 4)
  const [layout, setLayout] = useState(() => nextWorldLayout(layoutInputs, aspect))
  if (layout.inputs !== layoutInputs || (!layout.settled && layout.aspect !== aspect)) {
    setLayout(nextWorldLayout(layoutInputs, aspect, layout))
  }
  const { positions } = layout
  const live = useRef(positions)
  useLayoutEffect(() => {
    live.current = { ...positions }
  }, [positions])
  const curveOffsets = useMemo(() => computeEdgeCurveOffsets(page.edges), [page.edges])
  const fitCamera = useMemo(
    () => fitCameraToNodes(page.nodes, positions, cardSizes, viewport.width, viewport.height),
    [cardSizes, page.nodes, positions, viewport.height, viewport.width]
  )
  const geometry = useMemo(
    () => indexEdges(page.edges, positions, curveOffsets),
    [positions, page.edges, curveOffsets]
  )
  const nodeGrid = useMemo(
    () => indexNodes(page.nodes, positions, cardSizes),
    [page.nodes, positions, cardSizes]
  )
  const dragged = useRef<string | null>(null)
  const ready = visible && viewport.width > 0 && viewport.height > 0 && !!page.nodes.length
  const updateCamera = useCallback((next: WorldCamera) => {
    cameraRef.current = next
    const label = zoomLabel.current
    const text = `${Math.round(next.zoom * 100)}%`
    if (label && label.textContent !== text) {
      label.textContent = text
    }
  }, [])
  useLayoutEffect(() => {
    if (manual.current !== view) {
      manual.current = null
      updateCamera(fitCamera)
    }
  }, [fitCamera, view, updateCamera])

  useEffect(() => {
    const client = new WorldCanvasLayoutClient()
    layoutClientRef.current = client
    return () => {
      client.dispose()
      layoutClientRef.current = null
    }
  }, [])

  useEffect(() => {
    const client = layoutClientRef.current
    if (!ready || !client || layout.settled) {
      return
    }
    let active = true
    void client
      .compute(layoutInputs.algorithm, layoutInputs.nodes, layoutInputs.edges, aspect)
      .then((result) => {
        if (!active || result.status !== 'ready') {
          return
        }
        const id = dragged.current
        const settled = id ? { ...result.positions, [id]: live.current[id] } : result.positions
        setLayout((current) =>
          current.inputs === layoutInputs && !current.settled && current.aspect === aspect
            ? {
                ...current,
                positions: settled,
                settled: true
              }
            : current
        )
      })
    return () => {
      active = false
    }
  }, [aspect, layoutInputs, layout.settled, ready])

  useEffect(() => {
    const container = containerRef.current
    const canvas = canvasRef.current
    if (!visible || !container || !canvas) {
      return
    }
    const syncMetrics = () => {
      const width = Math.max(1, canvas.clientWidth)
      const height = Math.max(1, canvas.clientHeight)
      const dpr = Math.min(2, window.devicePixelRatio || 1)
      if (width > 1 && height > 1) {
        setViewport((old) =>
          old.width === width && old.height === height && old.dpr === dpr
            ? old
            : { width, height, dpr }
        )
      }
    }
    setTheme(readWorldCanvasTheme(container))
    const resizeObserver =
      typeof ResizeObserver !== 'undefined' ? new ResizeObserver(syncMetrics) : null
    syncMetrics()
    resizeObserver?.observe(canvas)

    const mutationObserver =
      typeof MutationObserver !== 'undefined'
        ? new MutationObserver(() => setTheme(readWorldCanvasTheme(container)))
        : null
    mutationObserver?.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ['class', 'style', 'data-theme']
    })
    return () => {
      resizeObserver?.disconnect()
      mutationObserver?.disconnect()
    }
  }, [canvasRef, containerRef, visible])

  const paint = useCallback(() => {
    rafRef.current = null
    const canvas = canvasRef.current
    if (!canvas || !theme || !ready) {
      return
    }
    const ctx = canvas.getContext('2d')
    if (!ctx) {
      return
    }
    const width = Math.round(viewport.width * viewport.dpr),
      height = Math.round(viewport.height * viewport.dpr)
    if (canvas.width !== width || canvas.height !== height) {
      canvas.width = width
      canvas.height = height
    }
    labelHits.current = drawWorldCanvas(
      ctx,
      {
        roles,
        ...viewport,
        camera: cameraRef.current,
        theme,
        nodes: page.nodes,
        edges: page.edges,
        displayLabels,
        positions: live.current,
        sizes: cardSizes,
        curveOffsets,
        selectedItem: selection,
        hoveredItem: hovered.current,
        t
      },
      dragged.current ? null : edgeLayer
    )
  }, [
    canvasRef,
    ready,
    theme,
    viewport,
    roles,
    page,
    displayLabels,
    cardSizes,
    curveOffsets,
    selection,
    t
  ])
  const schedule = useCallback(() => {
    if (rafRef.current === null) {
      rafRef.current = requestAnimationFrame(paint)
    }
  }, [paint])
  useLayoutEffect(() => {
    edgeLayer.current = null
    schedule()
    return () => {
      if (rafRef.current !== null) {
        cancelAnimationFrame(rafRef.current)
      }
      rafRef.current = null
    }
  }, [schedule, positions])
  function applyCamera(next: WorldCamera) {
    manual.current = next === fitCamera ? null : view
    updateCamera(next)
    schedule()
  }
  function setHovered(next: WorldSelection | null) {
    if (next?.id === hovered.current?.id && next?.kind === hovered.current?.kind) {
      return
    }
    hovered.current = next
    if (canvasRef.current) {
      canvasRef.current.style.cursor = next ? 'pointer' : ''
    }
    schedule()
  }
  function moveNode(id: string, x: number, y: number) {
    manual.current = view
    dragged.current = id
    live.current[id] = { x, y }
    schedule()
  }
  function finishDrag() {
    if (!dragged.current) {
      return
    }
    dragged.current = null
    const moved = { ...live.current }
    const camera = cameraRef.current
    setLayout((current) => ({
      ...current,
      positions: moved,
      camera,
      settled: true
    }))
  }
  return {
    viewport,
    labelHits,
    roles,
    cardSizes,
    positions,
    curveOffsets,
    cameraRef,
    zoomLabel,
    nodeGrid,
    setHovered,
    finishDrag,
    geometry,
    fitCamera,
    applyCamera,
    moveNode
  }
}
