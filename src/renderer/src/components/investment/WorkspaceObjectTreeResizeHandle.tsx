import { useCallback, useEffect } from 'react'
import { useTranslate } from '@/i18n/use-translate'
import { useSidebarResize } from '@/hooks/useSidebarResize'
import { cn } from '@/lib/class-names'
import {
  normalizeWorkspaceTreeHeight,
  WORKSPACE_TREE_MAX_STORED_HEIGHT,
  WORKSPACE_TREE_MIN_HEIGHT
} from './investment-view-prefs'

const SIBLING_PROJECTS_MIN_HEIGHT = 140
const BOTS_SIBLING_MIN_HEIGHT = 56
const RESIZE_STEP_PX = 8

export function computeWorkspaceTreeMaxHeight(
  currentTreeHeight: number,
  siblingListHeight: number,
  siblingMinHeight = SIBLING_PROJECTS_MIN_HEIGHT
): number {
  if (!Number.isFinite(siblingListHeight) || siblingListHeight <= 0) {
    return WORKSPACE_TREE_MAX_STORED_HEIGHT
  }
  const available = currentTreeHeight + Math.max(0, siblingListHeight - siblingMinHeight)
  return Math.min(
    WORKSPACE_TREE_MAX_STORED_HEIGHT,
    Math.max(WORKSPACE_TREE_MIN_HEIGHT, Math.round(available))
  )
}

function measureWorkspaceTreeMaxHeight(section: HTMLElement): number {
  const projectsSlot = section.parentElement?.querySelector<HTMLElement>(
    ':scope > [data-sidebar-projects-list]'
  )
  if (projectsSlot) {
    return computeWorkspaceTreeMaxHeight(
      section.offsetHeight,
      projectsSlot.offsetHeight,
      SIBLING_PROJECTS_MIN_HEIGHT
    )
  }
  const sibling = section.previousElementSibling
  if (sibling instanceof HTMLElement) {
    return computeWorkspaceTreeMaxHeight(
      section.offsetHeight,
      sibling.offsetHeight,
      BOTS_SIBLING_MIN_HEIGHT
    )
  }
  return WORKSPACE_TREE_MAX_STORED_HEIGHT
}

export function useWorkspaceTreeResize({
  treeOpen,
  savedHeight,
  onChangeHeight
}: {
  treeOpen: boolean
  savedHeight: number | null
  onChangeHeight: (next: number | null) => void
}) {
  const normalizedSaved = normalizeWorkspaceTreeHeight(savedHeight)

  const { containerRef, isResizing, onResizeStart } = useSidebarResize<HTMLElement>({
    axis: 'y',
    isOpen: treeOpen,
    width: treeOpen ? (normalizedSaved ?? 0) : 0,
    minWidth: WORKSPACE_TREE_MIN_HEIGHT,
    maxWidth: WORKSPACE_TREE_MAX_STORED_HEIGHT,
    deltaSign: -1,
    setWidth: (nextHeight) => {
      onChangeHeight(normalizeWorkspaceTreeHeight(nextHeight))
    },
    measureStartSize: (section) => section.offsetHeight,
    measureMaxSize: measureWorkspaceTreeMaxHeight,
    applyRenderedSize: (section, size) => {
      section.style.height = treeOpen && size > 0 ? `${size}px` : ''
    }
  })

  useEffect(() => {
    const section = containerRef.current
    if (!section || !treeOpen || normalizedSaved === null) {
      if (section) {
        section.style.maxHeight = ''
      }
      return
    }
    const syncCap = (): void => {
      section.style.maxHeight = `${measureWorkspaceTreeMaxHeight(section)}px`
    }
    syncCap()
    const parent = section.parentElement
    if (!parent || typeof ResizeObserver === 'undefined') {
      return () => {
        section.style.maxHeight = ''
      }
    }
    const observer = new ResizeObserver(syncCap)
    observer.observe(parent)
    return () => {
      observer.disconnect()
      section.style.maxHeight = ''
    }
  }, [containerRef, normalizedSaved, treeOpen])

  const startResize = useCallback(
    (event: React.MouseEvent) => {
      // The drag overlay captures mouse events on first press, so detect double-click directly here.
      if (event.detail >= 2) {
        event.preventDefault()
        onChangeHeight(null)
        return
      }
      onResizeStart(event)
    },
    [onChangeHeight, onResizeStart]
  )

  return {
    containerRef,
    isResizing,
    startResize,
    normalizedSaved
  }
}

export function WorkspaceObjectTreeResizeHandle({
  containerRef,
  savedHeight,
  isResizing,
  onStartResize,
  onChangeHeight
}: {
  containerRef: React.RefObject<HTMLElement | null>
  savedHeight: number | null
  isResizing: boolean
  onStartResize: (event: React.MouseEvent) => void
  onChangeHeight: (next: number | null) => void
}): React.JSX.Element {
  const t = useTranslate()

  return (
    <div
      role="separator"
      tabIndex={0}
      aria-orientation="horizontal"
      aria-valuemin={WORKSPACE_TREE_MIN_HEIGHT}
      aria-valuemax={WORKSPACE_TREE_MAX_STORED_HEIGHT}
      aria-valuenow={savedHeight ?? WORKSPACE_TREE_MIN_HEIGHT}
      aria-label={t('investment.tree.resize', 'Resize workspace tree')}
      data-workspace-object-tree-resize-handle=""
      className={cn(
        'group absolute inset-x-0 -top-1 z-10 h-2 cursor-row-resize outline-none focus-visible:bg-ring/10',
        isResizing && 'bg-ring/10'
      )}
      onMouseDown={onStartResize}
      onFocus={(event) => {
        const currentHeight = containerRef.current?.offsetHeight ?? WORKSPACE_TREE_MIN_HEIGHT
        event.currentTarget.setAttribute('aria-valuenow', String(currentHeight))
      }}
      onKeyDown={(event) => {
        if (event.key === 'Home') {
          event.preventDefault()
          onChangeHeight(null)
          return
        }
        if (event.key !== 'ArrowUp' && event.key !== 'ArrowDown') {
          return
        }
        event.preventDefault()
        const section = containerRef.current
        if (!section) {
          return
        }
        const delta = event.key === 'ArrowUp' ? RESIZE_STEP_PX : -RESIZE_STEP_PX
        const maxHeight = measureWorkspaceTreeMaxHeight(section)
        const nextHeight = Math.max(
          WORKSPACE_TREE_MIN_HEIGHT,
          Math.min(maxHeight, section.offsetHeight + delta)
        )
        section.style.height = `${nextHeight}px`
        onChangeHeight(nextHeight)
        event.currentTarget.setAttribute('aria-valuenow', String(nextHeight))
      }}
    >
      <div className="absolute inset-x-0 top-0.75 h-px bg-transparent transition-colors group-hover:bg-worktree-sidebar-ring group-active:bg-worktree-sidebar-ring group-focus-visible:bg-worktree-sidebar-ring" />
    </div>
  )
}
