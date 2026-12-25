import { Link, MoreHorizontal, Pause, Pencil, Play, ShieldCheck, Trash2 } from 'lucide-react'
import { Button } from '@/components/ui/button'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger
} from '@/components/ui/dropdown-menu'
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip'
import { useTranslate } from '@/i18n/use-translate'
import type { SetupTrustMismatch } from '../../../../../shared/worktree/create-types'
import { preloadAutomationsEditorDialog } from '../LazyAutomationsPageEditorDialog'
import type { AutomationListRow } from './automation-list-row-identity'

export function AutomationRowActions({
  row,
  enabled,
  canRunNow,
  runAvailabilityMessage,
  canEdit,
  canToggle,
  canDelete,
  copyUrl,
  copyUrlLabel,
  reviewContent,
  reviewSetupLabel,
  onRunNow,
  onEdit,
  onToggle,
  onDelete,
  onReviewSetup
}: {
  row: AutomationListRow
  enabled: boolean
  canRunNow: boolean
  runAvailabilityMessage?: string
  canEdit: boolean
  canToggle: boolean
  canDelete: boolean
  copyUrl: (() => void) | null
  copyUrlLabel: string
  reviewContent: SetupTrustMismatch | null | undefined
  reviewSetupLabel: string
  onRunNow: (row: AutomationListRow) => void
  onEdit: (row: AutomationListRow) => void
  onToggle: (row: AutomationListRow) => void
  onDelete: (row: AutomationListRow) => void
  onReviewSetup?: (row: AutomationListRow, content: SetupTrustMismatch) => void
}): React.JSX.Element {
  const t = useTranslate()
  const runLabel = runAvailabilityMessage
    ? runAvailabilityMessage
    : t('auto.components.automations.AutomationsPage.2faecab10b', 'Run Now')
  const toggleLabel = enabled
    ? t('auto.components.automations.AutomationsPage.b457436d6a', 'Pause')
    : t('auto.components.automations.AutomationsPage.376631ef2b', 'Resume')
  const editLabel = t('auto.components.automations.AutomationsPage.f4612e3f78', 'Edit')

  const dropdownRunItem = (
    <DropdownMenuItem
      disabled={!canRunNow}
      onSelect={() => {
        if (canRunNow) {
          onRunNow(row)
        }
      }}
    >
      <Play className="size-3.5" />
      <span className="min-w-0 truncate">{runLabel}</span>
    </DropdownMenuItem>
  )

  return (
    <div className="flex items-center justify-end gap-0.5 justify-self-end">
      <div className="hidden items-center gap-0.5 transition-opacity @3xl:flex can-hover:opacity-0 can-hover:group-hover/row:opacity-100 can-hover:group-focus-within/row:opacity-100">
        <Tooltip>
          <TooltipTrigger asChild>
            <Button
              type="button"
              variant="ghost-muted"
              size="icon-xs"
              disabled={!canRunNow}
              aria-label={runLabel}
              onClick={(event) => {
                event.stopPropagation()
                if (canRunNow) {
                  onRunNow(row)
                }
              }}
            >
              <Play className="size-3.5" />
            </Button>
          </TooltipTrigger>
          <TooltipContent side="top" sideOffset={4}>
            {runLabel}
          </TooltipContent>
        </Tooltip>
        <Tooltip>
          <TooltipTrigger asChild>
            <Button
              type="button"
              variant="ghost-muted"
              size="icon-xs"
              disabled={!canToggle}
              aria-label={toggleLabel}
              onClick={(event) => {
                event.stopPropagation()
                onToggle(row)
              }}
            >
              {enabled ? <Pause className="size-3.5" /> : <Play className="size-3.5" />}
            </Button>
          </TooltipTrigger>
          <TooltipContent side="top" sideOffset={4}>
            {toggleLabel}
          </TooltipContent>
        </Tooltip>
        <Tooltip>
          <TooltipTrigger asChild>
            <Button
              type="button"
              variant="ghost-muted"
              size="icon-xs"
              disabled={!canEdit}
              aria-label={editLabel}
              onPointerEnter={preloadAutomationsEditorDialog}
              onFocus={preloadAutomationsEditorDialog}
              onClick={(event) => {
                event.stopPropagation()
                onEdit(row)
              }}
            >
              <Pencil className="size-3.5" />
            </Button>
          </TooltipTrigger>
          <TooltipContent side="top" sideOffset={4}>
            {editLabel}
          </TooltipContent>
        </Tooltip>
      </div>
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <Button
            type="button"
            variant="ghost-muted"
            size="icon-toolbar"
            aria-label={t(
              'auto.components.automations.AutomationListLocalRows.c92c9463c6',
              'Automation actions'
            )}
            onPointerEnter={preloadAutomationsEditorDialog}
            onFocus={preloadAutomationsEditorDialog}
            onClick={(event) => event.stopPropagation()}
          >
            <MoreHorizontal className="size-4" />
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end" className="w-48">
          {!runAvailabilityMessage ? (
            dropdownRunItem
          ) : (
            <div title={runAvailabilityMessage}>{dropdownRunItem}</div>
          )}
          <DropdownMenuItem disabled={!canEdit} onSelect={() => onEdit(row)}>
            <Pencil className="size-3.5" />
            {editLabel}
          </DropdownMenuItem>
          {copyUrl ? (
            <DropdownMenuItem onSelect={copyUrl}>
              <Link className="size-3.5" />
              {copyUrlLabel}
            </DropdownMenuItem>
          ) : null}
          <DropdownMenuItem disabled={!canToggle} onSelect={() => onToggle(row)}>
            {enabled ? <Pause className="size-3.5" /> : <Play className="size-3.5" />}
            {toggleLabel}
          </DropdownMenuItem>
          {reviewContent ? (
            <DropdownMenuItem onSelect={() => onReviewSetup?.(row, reviewContent)}>
              <ShieldCheck className="size-3.5" />
              {reviewSetupLabel}
            </DropdownMenuItem>
          ) : null}
          <DropdownMenuSeparator />
          <DropdownMenuItem
            variant="destructive"
            disabled={!canDelete}
            onSelect={() => onDelete(row)}
          >
            <Trash2 className="size-3.5" />
            {t('auto.components.automations.AutomationsPage.15e0bfb13b', 'Delete')}
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
    </div>
  )
}
