import { useAppStoreKey } from '@/store/use-app-store-keys'
import { appStoreActions } from '@/store/actions'
import {
  BookOpen,
  ChevronRight,
  FolderSymlink,
  LineChart,
  ListChecks,
  PanelRight,
  Plus,
  SlidersHorizontal,
  Wallet
} from 'lucide-react'
import { useTranslate } from '@/i18n/use-translate'
import { cn } from '@/lib/class-names'
import { Button } from '../ui/button'
import { Checkbox } from '../ui/checkbox'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger
} from '../ui/dropdown-menu'
import { Popover, PopoverContent, PopoverTrigger } from '../ui/popover'
import { Tooltip, TooltipContent, TooltipTrigger } from '../ui/tooltip'
import type { SidebarTreePrefs } from './investment-view-prefs'
import { defaultChartRef, type WorkspaceObjectRef } from './workspace-object-ref'

export function WorkspaceObjectTreeHeader({
  scopeTitle,
  workspacePicker,
  onOpenWorkspace,
  setupLabel,
  treeOpen,
  onToggleTreeOpen,
  treePrefs,
  setTreePrefs,
  onOpenRef
}: {
  scopeTitle: string
  workspacePicker?: React.ReactNode
  onOpenWorkspace?: () => void
  setupLabel: string
  treeOpen: boolean
  onToggleTreeOpen: () => void
  treePrefs: SidebarTreePrefs
  setTreePrefs: (patch: Partial<SidebarTreePrefs>) => void
  onOpenRef: (ref: WorkspaceObjectRef) => void
}): React.JSX.Element {
  const t = useTranslate()
  const openSourceLabel = t('investment.tree.openSource', 'Open {{workspace}}', {
    workspace: scopeTitle
  })
  const rightSidebarOpen = useAppStoreKey('rightSidebarOpen')
  const setRightSidebarOpen = appStoreActions.setRightSidebarOpen
  const setRightSidebarTab = appStoreActions.setRightSidebarTab

  return (
    <div className="mb-1 flex items-center justify-between gap-1 px-1">
      <button
        type="button"
        onClick={onToggleTreeOpen}
        aria-expanded={treeOpen}
        className="flex min-w-0 flex-1 items-center gap-1 rounded px-0.5 py-0.5 text-left hover:bg-worktree-sidebar-accent/50"
      >
        <ChevronRight
          className={cn(
            'size-3 shrink-0 text-worktree-sidebar-foreground/55 transition-transform',
            treeOpen && 'rotate-90'
          )}
        />
        <span className="min-w-0 truncate text-xs font-medium text-worktree-sidebar-foreground/70">
          {!onOpenWorkspace && <>{t('investment.tree.workspacePrefix', 'Workspace')} · </>}
          {scopeTitle}
        </span>
      </button>
      <div className="flex shrink-0 items-center gap-0.5">
        {workspacePicker}
        {onOpenWorkspace && (
          <Tooltip>
            <TooltipTrigger asChild>
              <Button
                type="button"
                variant="ghost-muted-inset"
                size="icon-xs"
                aria-label={openSourceLabel}
                onClick={onOpenWorkspace}
              >
                <FolderSymlink className="size-3.5" />
              </Button>
            </TooltipTrigger>
            <TooltipContent side="top" sideOffset={4}>
              {openSourceLabel}
            </TooltipContent>
          </Tooltip>
        )}
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <Button
              type="button"
              variant="ghost-muted-inset"
              size="icon-xs"
              aria-label={t('investment.tree.newObject', 'Add research view')}
            >
              <Plus className="size-3.5" />
            </Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end">
            <DropdownMenuItem onSelect={() => onOpenRef(defaultChartRef(t))}>
              <LineChart className="size-3.5" />
              {t('investment.tree.openChart', 'Open Chart')}
            </DropdownMenuItem>
            <DropdownMenuItem
              onSelect={() =>
                onOpenRef({
                  kind: 'knowledge',
                  objectId: 'knowledge',
                  label: t('investment.knowledge', 'Knowledge')
                })
              }
            >
              <BookOpen className="size-3.5" />
              {t('investment.knowledge', 'Knowledge')}
            </DropdownMenuItem>
            <DropdownMenuItem
              onSelect={() =>
                onOpenRef({
                  kind: 'portfolio',
                  objectId: 'portfolio',
                  label: t('investment.portfolio', 'Portfolio')
                })
              }
            >
              <Wallet className="size-3.5" />
              {t('investment.portfolio', 'Portfolio')}
            </DropdownMenuItem>
            <DropdownMenuItem
              onSelect={() =>
                onOpenRef({
                  kind: 'watchlist',
                  objectId: 'watch',
                  label: t('investment.watch', 'Watchlist')
                })
              }
            >
              <ListChecks className="size-3.5" />
              {t('investment.watch', 'Watchlist')}
            </DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>

        <Popover>
          <Tooltip>
            <TooltipTrigger asChild>
              <PopoverTrigger asChild>
                <Button
                  type="button"
                  variant="ghost-muted-inset"
                  size="icon-xs"
                  aria-label={t('investment.viewOptions', 'View options')}
                >
                  <SlidersHorizontal className="size-3.5" />
                </Button>
              </PopoverTrigger>
            </TooltipTrigger>
            <TooltipContent side="top" sideOffset={4}>
              {t('investment.viewOptions', 'View options')}
            </TooltipContent>
          </Tooltip>
          <PopoverContent align="end" tone="panel" className="w-56">
            <div className="space-y-2.5 p-3 text-xs">
              <p className="text-2xs font-medium text-muted-foreground">
                {t('investment.tree.visibleSections', 'Sidebar sections')}
              </p>
              <label className="flex cursor-pointer items-center gap-2">
                <Checkbox
                  size="sm"
                  checked={!treePrefs.hideSessions}
                  onCheckedChange={(checked) => setTreePrefs({ hideSessions: checked !== true })}
                />
                <span>{t('investment.tree.sessions', 'Sessions')}</span>
              </label>
              <label className="flex cursor-pointer items-center gap-2">
                <Checkbox
                  size="sm"
                  checked={!treePrefs.hideCharts}
                  onCheckedChange={(checked) => setTreePrefs({ hideCharts: checked !== true })}
                />
                <span>{t('investment.tree.charts', 'Charts')}</span>
              </label>
              <label className="flex cursor-pointer items-center gap-2">
                <Checkbox
                  size="sm"
                  checked={!treePrefs.hideAutomations}
                  onCheckedChange={(checked) => setTreePrefs({ hideAutomations: checked !== true })}
                />
                <span>{t('auto.components.sidebar.SidebarNav.f323383e9a', 'Automations')}</span>
              </label>
              <div className="space-y-1 border-t border-border pt-2">
                <Button
                  type="button"
                  size="xs"
                  variant="ghost"
                  className="w-full justify-start"
                  onClick={() => {
                    if (!rightSidebarOpen) {
                      setRightSidebarTab('source-details')
                      setRightSidebarOpen(true)
                    } else {
                      setRightSidebarOpen(false)
                    }
                  }}
                >
                  <PanelRight className="size-3.5" />
                  {rightSidebarOpen
                    ? t('investment.tree.hideInspector', 'Hide inspector')
                    : t('investment.tree.showInspector', 'Show inspector')}
                </Button>
                <Button
                  type="button"
                  size="xs"
                  variant="ghost"
                  className="w-full justify-start"
                  onClick={() => onOpenRef({ kind: 'setup', objectId: 'setup', label: setupLabel })}
                >
                  <SlidersHorizontal className="size-3.5" />
                  {setupLabel}
                </Button>
              </div>
            </div>
          </PopoverContent>
        </Popover>
      </div>
    </div>
  )
}
