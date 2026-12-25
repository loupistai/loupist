import { ChevronRight, Columns2 } from 'lucide-react'
import { useTranslate } from '@/i18n/use-translate'
import { cn } from '@/lib/class-names'
import { isImeOwnedKeyboardEvent } from '@/lib/text-input/ime/ime-composition-keyboard-event'
import { LoadingSpinner } from '../ui/LoadingSpinner'
import { Button } from '../ui/button'
import { Tooltip, TooltipContent, TooltipTrigger } from '../ui/tooltip'
import { ChartModeTag } from './ChartModeTag'
import type { WorkspaceTreeItemRow } from './workspace-object-tree-rows'

export function WorkspaceObjectTreeRow({
  row,
  defaultTabStop = false
}: {
  row: WorkspaceTreeItemRow
  defaultTabStop?: boolean
}): React.JSX.Element {
  const t = useTranslate()
  const Icon = row.icon
  const nested = row.id.includes(':')
  const sideLabel = t('investment.openBeside', 'Open {{view}} to the side', {
    view: row.label
  })

  return (
    <div
      role="treeitem"
      data-workspace-object-row={row.id}
      aria-selected={row.selected}
      aria-busy={row.busy || undefined}
      aria-expanded={row.expandable ? row.expandable.expanded : undefined}
      tabIndex={row.selected || defaultTabStop ? 0 : -1}
      className={cn(
        'group flex items-center rounded-md pr-1',
        nested && 'pl-3',
        row.selected
          ? 'bg-worktree-sidebar-accent text-worktree-sidebar-accent-foreground'
          : 'hover:bg-worktree-sidebar-accent/60'
      )}
      onKeyDown={(event) => {
        if (event.target !== event.currentTarget || isImeOwnedKeyboardEvent(event)) {
          return
        }
        if (event.key === 'Enter' || event.key === ' ') {
          event.preventDefault()
          row.onOpen()
        }
      }}
    >
      {row.expandable ? (
        <button
          type="button"
          tabIndex={-1}
          aria-label={
            row.expandable.expanded
              ? t('investment.tree.collapse', 'Collapse')
              : t('investment.tree.expand', 'Expand')
          }
          onClick={row.expandable.onToggle}
          className="flex size-5 shrink-0 items-center justify-center rounded text-worktree-sidebar-foreground/60 hover:text-worktree-sidebar-foreground"
        >
          <ChevronRight
            className={cn('size-3 transition-transform', row.expandable.expanded && 'rotate-90')}
          />
        </button>
      ) : (
        <span className="w-2 shrink-0" aria-hidden="true" />
      )}
      <button
        type="button"
        aria-current={row.selected ? 'page' : undefined}
        onClick={row.onOpen}
        className="flex min-w-0 flex-1 items-center gap-1.5 rounded px-1.5 py-1 text-left text-xs text-worktree-sidebar-foreground"
      >
        {!row.mode && <Icon className="size-3.5 shrink-0 text-worktree-sidebar-foreground/70" />}
        <span className="min-w-0 flex-1 truncate">{row.label}</span>
        {row.busy && <LoadingSpinner className="size-3.5" />}
        {row.delta ? (
          row.delta.title ? (
            <Tooltip>
              <TooltipTrigger asChild>
                <span
                  data-workspace-object-delta=""
                  className={cn(
                    'shrink-0 text-right font-mono text-2xs tabular-nums',
                    row.delta.flat
                      ? 'text-worktree-sidebar-foreground/80'
                      : row.delta.positive
                        ? 'text-[color-mix(in_srgb,var(--status-success)_85%,var(--worktree-sidebar-foreground))]'
                        : 'text-[color-mix(in_srgb,var(--destructive)_80%,var(--worktree-sidebar-foreground))]'
                  )}
                >
                  {row.delta.text}
                </span>
              </TooltipTrigger>
              <TooltipContent side="top" sideOffset={4}>
                {row.delta.title}
              </TooltipContent>
            </Tooltip>
          ) : (
            <span
              data-workspace-object-delta=""
              className={cn(
                'shrink-0 text-right font-mono text-2xs tabular-nums',
                row.delta.flat
                  ? 'text-worktree-sidebar-foreground/80'
                  : row.delta.positive
                    ? 'text-[color-mix(in_srgb,var(--status-success)_85%,var(--worktree-sidebar-foreground))]'
                    : 'text-[color-mix(in_srgb,var(--destructive)_80%,var(--worktree-sidebar-foreground))]'
              )}
            >
              {row.delta.text}
            </span>
          )
        ) : row.meta ? (
          <span className="shrink-0 font-mono text-2xs tabular-nums text-worktree-sidebar-foreground/80">
            {row.meta}
          </span>
        ) : null}
        {row.mode && <ChartModeTag mode={row.mode} feed={row.feed} compact />}
      </button>
      {row.onOpenBeside ? (
        <span className="inline-flex opacity-0 transition-opacity group-hover:opacity-100 group-focus-within:opacity-100">
          <Tooltip>
            <TooltipTrigger asChild>
              <Button
                type="button"
                variant="ghost-muted-inset"
                size="icon-xs"
                aria-label={sideLabel}
                onClick={row.onOpenBeside}
              >
                <Columns2 className="size-3.5" />
              </Button>
            </TooltipTrigger>
            <TooltipContent side="top" sideOffset={4}>
              {sideLabel}
            </TooltipContent>
          </Tooltip>
        </span>
      ) : null}
    </div>
  )
}
