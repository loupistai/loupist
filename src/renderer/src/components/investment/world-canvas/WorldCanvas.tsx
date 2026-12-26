import { useEffect, useRef, useEffectEvent, type KeyboardEvent } from 'react'
import { WorldZoom } from './WorldZoom'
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
  view = mode,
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
  view?: string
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

  const {
    viewport,
    roles,
    labelHits,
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
  } = useWorldCanvasController({
    containerRef,
    canvasRef,
    page,
    mode,
    view,
    displayLabels,
    selection,
    t
  })
  const zoomCentered = (factor: number) =>
    applyCamera(
      zoomAtPoint(
        cameraRef.current,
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
      wx: (sx - viewport.width / 2) / cameraRef.current.zoom + cameraRef.current.x,
      wy: (sy - viewport.height / 2) / cameraRef.current.zoom + cameraRef.current.y
    }
  }

  const pickNode = (wx: number, wy: number) =>
    hitTestWorldNode(wx, wy, nodeGrid.query({ x: wx, y: wy, w: 0, h: 0 }), positions, cardSizes)
  const pickAt = (wx: number, wy: number): WorldSelection | null => {
    const label = labelHits.current.find(
      ({ x, y, w, h }) => wx >= x && wx <= x + w && wy >= y && wy <= y + h
    )
    if (label) {
      return { kind: label.kind, id: label.id }
    }
    const hitNode = pickNode(wx, wy)
    if (hitNode) {
      return { kind: 'node', id: hitNode.id }
    }
    const hitEdge = hitTestWorldEdge(
      wx,
      wy,
      geometry.query({
        x: wx - 10 / cameraRef.current.zoom,
        y: wy - 10 / cameraRef.current.zoom,
        w: 20 / cameraRef.current.zoom,
        h: 20 / cameraRef.current.zoom
      }),
      positions,
      cardSizes,
      curveOffsets,
      10 / cameraRef.current.zoom
    )
    return hitEdge ? { kind: 'edge', id: hitEdge.id } : null
  }

  const wheel = useEffectEvent((event: WheelEvent) => {
    const canvas = canvasRef.current
    if (!canvas) {
      return
    }
    event.preventDefault()
    const rect = canvas.getBoundingClientRect()
    const sx = event.clientX - rect.left
    const sy = event.clientY - rect.top
    const factor = event.deltaY < 0 ? 1.12 : 0.89
    applyCamera(
      zoomAtPoint(cameraRef.current, factor, sx, sy, viewport.width, viewport.height, fitCamera)
    )
  })
  useEffect(() => {
    const canvas = canvasRef.current
    if (!canvas) {
      return
    }
    const handleWheel = (event: WheelEvent) => wheel(event)
    canvas.addEventListener('wheel', handleWheel, { passive: false })
    return () => {
      canvas.removeEventListener('wheel', handleWheel)
    }
  }, [])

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
        const screen = worldToScreen(
          pos.x,
          pos.y,
          cameraRef.current,
          viewport.width,
          viewport.height
        )
        if (
          screen.x < 40 ||
          screen.x > viewport.width - 40 ||
          screen.y < 40 ||
          screen.y > viewport.height - 40
        ) {
          applyCamera({ ...cameraRef.current, x: pos.x, y: pos.y })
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
      finishDrag()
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
        style={{ touchAction: 'none' }}
        className={
          !page.nodes.length
            ? 'invisible min-h-0 w-full flex-1'
            : 'block min-h-0 w-full flex-1 cursor-grab active:cursor-grabbing'
        }
        onPointerDown={(event) => {
          if (event.button !== 0) {
            return
          }
          containerRef.current?.focus({ preventScroll: true })
          const coords = pointerWorldCoords(event.clientX, event.clientY)
          const hit = coords ? pickNode(coords.wx, coords.wy) : null
          const nodePos = hit ? positions[hit.id] : undefined
          dragRef.current = {
            pointerId: event.pointerId,
            startX: event.clientX,
            startY: event.clientY,
            camX: cameraRef.current.x,
            camY: cameraRef.current.y,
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
                moveNode(
                  drag.nodeId,
                  drag.nodeX + dx / cameraRef.current.zoom,
                  drag.nodeY + dy / cameraRef.current.zoom
                )
              } else {
                applyCamera({
                  ...cameraRef.current,
                  x: drag.camX - dx / cameraRef.current.zoom,
                  y: drag.camY - dy / cameraRef.current.zoom
                })
              }
              return
            }
          }
          const coords = pointerWorldCoords(event.clientX, event.clientY)
          if (coords) {
            const next = pickAt(coords.wx, coords.wy)
            setHovered(next)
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
          const hit = pickNode(coords.wx, coords.wy)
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
        <WorldZoom
          zoomLabel={zoomLabel}
          zoomCentered={zoomCentered}
          fit={() => applyCamera(fitCamera)}
        />
      </div>
    </div>
  )
}
