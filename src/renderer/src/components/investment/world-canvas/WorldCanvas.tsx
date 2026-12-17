import { useEffect, useRef, useState, type KeyboardEvent } from 'react'
import { Maximize2, Minus, Plus } from 'lucide-react'
import { useTranslate } from '@/i18n/use-translate'
import { isImeOwnedKeyboardEvent } from '@/lib/text-input/ime/ime-composition-keyboard-event'
import type { WorldNode, WorldPage } from '../../../../../shared/loupist/world-query'
import { Button } from '../../ui/button'
import { useWorldCanvasController } from './use-world-canvas-controller'
import {
  hitTestWorldEdge,
  hitTestWorldNode,
  worldToScreen,
  zoomAtPoint
} from './world-canvas-viewport'
import { WorldLegend } from './WorldLegend'
import type { WorldSelection } from './world-explorer-state'

export function WorldCanvas({
  page,
  mode,
  displayLabels,
  selection,
  hasCommunity,
  onSelect,
  onDrillDownCommunity,
  onFocusEntity,
  onExitCommunity,
  onLoadMore,
  loadingMore = false
}: {
  page: WorldPage
  mode: 'search' | 'neighborhood' | 'ppr' | 'paths' | 'compare'
  displayLabels: ReadonlyMap<string, string>
  selection: WorldSelection | null
  hasCommunity: boolean
  onSelect: (next: WorldSelection | null) => void
  onDrillDownCommunity: (node: Extract<WorldNode, { kind: 'supernode' }>) => void
  onFocusEntity: (node: Extract<WorldNode, { kind: 'entity' }>) => void
  onExitCommunity: () => void
  onLoadMore?: () => void
  loadingMore?: boolean
}): React.JSX.Element {
  const t = useTranslate()
  const containerRef = useRef<HTMLDivElement>(null)
  const canvasRef = useRef<HTMLCanvasElement>(null)
  const dragRef = useRef<{
    pointerId: number
    startX: number
    startY: number
    camX: number
    camY: number
    nodeId: string | null
    nodeX: number
    nodeY: number
    moved: boolean
  } | null>(null)
  const [hovered, setHovered] = useState<WorldSelection | null>(null)

  const {
    viewport,
    roles,
    labelHits,
    cardSizes,
    positions,
    curveOffsets,
    camera,
    fitCamera,
    applyCamera,
    moveNode
  } = useWorldCanvasController({
    containerRef,
    canvasRef,
    page,
    mode,
    displayLabels,
    selection,
    hovered,
    t
  })
  const zoomPct = Math.round(camera.zoom * 100)
  const zoomCentered = (factor: number) =>
    applyCamera(
      zoomAtPoint(
        camera,
        factor,
        viewport.width / 2,
        viewport.height / 2,
        viewport.width,
        viewport.height,
        fitCamera
      )
    )

  const pointerWorldCoords = (clientX: number, clientY: number) => {
    const rect = canvasRef.current?.getBoundingClientRect()
    if (!rect) {
      return null
    }
    const sx = clientX - rect.left
    const sy = clientY - rect.top
    return {
      sx,
      sy,
      wx: (sx - viewport.width / 2) / camera.zoom + camera.x,
      wy: (sy - viewport.height / 2) / camera.zoom + camera.y
    }
  }

  const pickAt = (wx: number, wy: number): WorldSelection | null => {
    const label = labelHits.current.find(
      ({ x, y, w, h }) => wx >= x && wx <= x + w && wy >= y && wy <= y + h
    )
    if (label) {
      return { kind: label.kind, id: label.id }
    }
    const hitNode = hitTestWorldNode(wx, wy, page.nodes, positions, cardSizes)
    if (hitNode) {
      return { kind: 'node', id: hitNode.id }
    }
    const hitEdge = hitTestWorldEdge(
      wx,
      wy,
      page.edges,
      positions,
      cardSizes,
      curveOffsets,
      10 / camera.zoom
    )
    return hitEdge ? { kind: 'edge', id: hitEdge.id } : null
  }

  useEffect(() => {
    const canvas = canvasRef.current
    if (!canvas) {
      return
    }
    const handleWheel = (event: WheelEvent) => {
      event.preventDefault()
      const rect = canvas.getBoundingClientRect()
      const sx = event.clientX - rect.left
      const sy = event.clientY - rect.top
      const factor = event.deltaY < 0 ? 1.12 : 0.89
      applyCamera(zoomAtPoint(camera, factor, sx, sy, viewport.width, viewport.height, fitCamera))
    }
    canvas.addEventListener('wheel', handleWheel, { passive: false })
    return () => {
      canvas.removeEventListener('wheel', handleWheel)
    }
  }, [applyCamera, camera, fitCamera, viewport.height, viewport.width])

  const handleKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.target !== event.currentTarget || isImeOwnedKeyboardEvent(event)) {
      return
    }
    if (event.key === 'Escape') {
      if (hasCommunity) {
        event.preventDefault()
        onExitCommunity()
      } else if (selection) {
        event.preventDefault()
        onSelect(null)
      }
      return
    }
    if (event.key === 'Enter' && selection?.kind === 'node') {
      const node = page.nodes.find((item) => item.id === selection.id)
      if (!node) {
        return
      }
      event.preventDefault()
      if (node.kind === 'supernode') {
        onDrillDownCommunity(node)
      } else {
        onFocusEntity(node)
      }
      return
    }
    if (
      event.key === 'ArrowRight' ||
      event.key === 'ArrowDown' ||
      event.key === 'ArrowLeft' ||
      event.key === 'ArrowUp'
    ) {
      if (!page.nodes.length) {
        return
      }
      event.preventDefault()
      const idx =
        selection?.kind === 'node' ? page.nodes.findIndex((item) => item.id === selection.id) : -1
      const delta = event.key === 'ArrowRight' || event.key === 'ArrowDown' ? 1 : -1
      const nextNode =
        page.nodes[(idx < 0 ? 0 : idx + delta + page.nodes.length) % page.nodes.length]
      onSelect({ kind: 'node', id: nextNode.id })
      const pos = positions[nextNode.id]
      if (pos) {
        const screen = worldToScreen(pos.x, pos.y, camera, viewport.width, viewport.height)
        if (
          screen.x < 40 ||
          screen.x > viewport.width - 40 ||
          screen.y < 40 ||
          screen.y > viewport.height - 40
        ) {
          applyCamera({ ...camera, x: pos.x, y: pos.y })
        }
      }
      return
    }
    if (event.key === '+' || event.key === '=') {
      event.preventDefault()
      zoomCentered(1.18)
    } else if (event.key === '-') {
      event.preventDefault()
      zoomCentered(0.85)
    } else if (event.key === '0') {
      event.preventDefault()
      applyCamera(fitCamera)
    }
  }

  const clearDrag = (pointerId: number) => {
    if (dragRef.current?.pointerId === pointerId) {
      dragRef.current = null
    }
  }

  return (
    <div
      ref={containerRef}
      tabIndex={0}
      role="region"
      aria-label={t(
        'investment.worldCanvas.canvasAriaLabel',
        'Interactive World graph. Arrow keys select nodes, Enter opens cluster, Escape returns.'
      )}
      onKeyDown={handleKeyDown}
      data-world-canvas-container="true"
      className="flex size-full min-w-0 flex-col overflow-hidden outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
    >
      <canvas
        ref={canvasRef}
        width={Math.round(viewport.width * viewport.dpr)}
        height={Math.round(viewport.height * viewport.dpr)}
        style={{ touchAction: 'none' }}
        className={
          !page.nodes.length
            ? 'invisible min-h-0 w-full flex-1'
            : hovered
              ? 'block min-h-0 w-full flex-1 cursor-pointer'
              : 'block min-h-0 w-full flex-1 cursor-grab active:cursor-grabbing'
        }
        onPointerDown={(event) => {
          if (event.button !== 0) {
            return
          }
          containerRef.current?.focus({ preventScroll: true })
          const coords = pointerWorldCoords(event.clientX, event.clientY)
          const hit = coords
            ? hitTestWorldNode(coords.wx, coords.wy, page.nodes, positions, cardSizes)
            : null
          const nodePos = hit ? positions[hit.id] : undefined
          dragRef.current = {
            pointerId: event.pointerId,
            startX: event.clientX,
            startY: event.clientY,
            camX: camera.x,
            camY: camera.y,
            nodeId: hit && nodePos ? hit.id : null,
            nodeX: nodePos?.x ?? 0,
            nodeY: nodePos?.y ?? 0,
            moved: false
          }
          event.currentTarget.setPointerCapture?.(event.pointerId)
        }}
        onPointerMove={(event) => {
          const drag = dragRef.current
          if (drag && drag.pointerId === event.pointerId) {
            const dx = event.clientX - drag.startX
            const dy = event.clientY - drag.startY
            if (Math.hypot(dx, dy) > 4) {
              drag.moved = true
            }
            if (drag.moved) {
              if (drag.nodeId) {
                applyCamera(camera)
                moveNode(drag.nodeId, drag.nodeX + dx / camera.zoom, drag.nodeY + dy / camera.zoom)
              } else {
                applyCamera({
                  ...camera,
                  x: drag.camX - dx / camera.zoom,
                  y: drag.camY - dy / camera.zoom
                })
              }
              return
            }
          }
          const coords = pointerWorldCoords(event.clientX, event.clientY)
          if (coords) {
            const next = pickAt(coords.wx, coords.wy)
            if (next?.id !== hovered?.id || next?.kind !== hovered?.kind) {
              setHovered(next)
            }
          }
        }}
        onPointerUp={(event) => {
          const drag = dragRef.current
          if (drag && drag.pointerId === event.pointerId) {
            clearDrag(event.pointerId)
            if (event.currentTarget.hasPointerCapture?.(event.pointerId)) {
              event.currentTarget.releasePointerCapture?.(event.pointerId)
            }
            if (!drag.moved) {
              const coords = pointerWorldCoords(event.clientX, event.clientY)
              if (coords) {
                setHovered(null)
                onSelect(pickAt(coords.wx, coords.wy))
              }
            }
          }
        }}
        onPointerCancel={(event) => clearDrag(event.pointerId)}
        onLostPointerCapture={(event) => clearDrag(event.pointerId)}
        onPointerLeave={() => setHovered(null)}
        onDoubleClick={(event) => {
          const coords = pointerWorldCoords(event.clientX, event.clientY)
          if (!coords) {
            return
          }
          const hit = hitTestWorldNode(coords.wx, coords.wy, page.nodes, positions, cardSizes)
          if (!hit) {
            applyCamera(fitCamera)
            return
          }
          if (hit.kind === 'supernode') {
            onDrillDownCommunity(hit)
          } else {
            onFocusEntity(hit)
          }
        }}
      />

      <div className="flex flex-wrap items-end justify-between gap-2 px-3 pb-3">
        <div className="flex flex-col items-start gap-1.5">
          <WorldLegend
            roles={roles}
            contested={page.nodes.some((node) => node.contestedCount > 0)}
          />
          {page.truncated || page.cursor !== null ? (
            <div className="flex flex-wrap items-center gap-2 rounded-md border bg-card/95 px-2.5 py-1 text-2xs text-muted-foreground shadow-xs">
              <span>
                {t(
                  'investment.worldCanvas.showingBounded',
                  'Showing {{nodes}} nodes · {{edges}} links',
                  {
                    nodes: page.nodes.length,
                    edges: page.edges.length
                  }
                )}
              </span>
              {page.cursor !== null && onLoadMore ? (
                <Button
                  type="button"
                  size="xs"
                  variant="outline"
                  disabled={loadingMore}
                  onClick={onLoadMore}
                >
                  {loadingMore
                    ? t('investment.worldCanvas.loadingMore', 'Loading…')
                    : t('investment.worldCanvas.loadMore', 'Load next page')}
                </Button>
              ) : null}
            </div>
          ) : null}
        </div>
        <div className="ml-auto flex items-center gap-1 rounded-xl border bg-card/95 p-1 shadow-xs">
          <Button
            type="button"
            size="icon-xs"
            variant="ghost"
            aria-label={t('investment.worldCanvas.zoomOut', 'Zoom out')}
            onClick={() => zoomCentered(0.85)}
          >
            <Minus className="size-3.5" />
          </Button>
          <span className="min-w-10 text-center font-mono text-2xs text-muted-foreground tabular-nums">
            {zoomPct}%
          </span>
          <Button
            type="button"
            size="icon-xs"
            variant="ghost"
            aria-label={t('investment.worldCanvas.zoomIn', 'Zoom in')}
            onClick={() => zoomCentered(1.18)}
          >
            <Plus className="size-3.5" />
          </Button>
          <Button
            type="button"
            size="icon-xs"
            variant="ghost"
            aria-label={t('investment.worldCanvas.fitView', 'Fit graph to view')}
            onClick={() => applyCamera(fitCamera)}
          >
            <Maximize2 className="size-3.5" />
          </Button>
        </div>
      </div>
    </div>
  )
}
