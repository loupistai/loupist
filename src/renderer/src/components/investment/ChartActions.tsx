import { useState } from 'react'
import { Copy, Ellipsis, Pencil, Trash2 } from 'lucide-react'
import { toast } from 'sonner'
import type { ChartMode, ChartSummary } from '../../../../shared/chart'
import type { ChartCommand } from '../../../../shared/rpc-contract/chart-params'
import { useTranslate } from '@/i18n/use-translate'
import { Button } from '../ui/button'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle
} from '../ui/dialog'
import { DialogCancel, DialogError } from '../ui/dialog-parts'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger
} from '../ui/dropdown-menu'
import { Input } from '../ui/input'
import { Tooltip, TooltipContent, TooltipTrigger } from '../ui/tooltip'
import { chartModeLabel } from './ChartModeTag'

type Chart = Pick<ChartSummary, 'id' | 'name' | 'mode' | 'cursor'>
type Edit = Extract<ChartCommand, { action: 'rename' | 'delete' | 'mode' }>

export function ChartActions({
  chart,
  workspace,
  scopeKey
}: {
  chart: Chart
  workspace: string
  scopeKey: string
}) {
  const t = useTranslate()
  const [editing, setEditing] = useState<{
    action: 'rename' | 'delete'
    cursor: number
    name: string
  }>()
  const [busy, setBusy] = useState(false)
  const [failed, setFailed] = useState(false)
  const actions = t('investment.chart.actions', 'Actions for {{name}}', { name: chart.name })
  const rename = t('investment.chart.rename', 'Rename chart')
  const remove = t('investment.chart.delete', 'Delete chart')
  const deleting = editing?.action === 'delete'
  const descriptions: Record<ChartMode, string> = {
    live: t('investment.chart.liveHint', 'Accept streaming updates'),
    batch: t('investment.chart.batchHint', 'Use scheduled imports and stop streaming'),
    fixed: t('investment.chart.fixedHint', 'Keep a snapshot and stop streaming')
  }
  function start(action: 'rename' | 'delete') {
    setFailed(false)
    setEditing({ action, cursor: chart.cursor, name: chart.name })
  }
  async function save(command: Edit) {
    if (busy) {
      return
    }
    function reportFailure() {
      if (command.action === 'mode') {
        toast.error(t('investment.chart.updateFailed', 'Could not update this chart. Try again.'))
      } else {
        setFailed(true)
      }
    }
    const assets = window.api.assets
    if (!assets) {
      reportFailure()
      return
    }
    setBusy(true)
    setFailed(false)
    try {
      await assets.chart({
        selector: `id:${workspace}`,
        objectId: chart.id,
        expectedScope: scopeKey,
        command
      })
      setEditing(undefined)
    } catch {
      reportFailure()
    }
    setBusy(false)
  }
  return (
    <>
      <DropdownMenu>
        <Tooltip>
          <TooltipTrigger asChild>
            <DropdownMenuTrigger asChild>
              <Button
                size="icon-toolbar"
                variant="ghost-muted-inset"
                disabled={busy}
                aria-label={actions}
              >
                <Ellipsis />
              </Button>
            </DropdownMenuTrigger>
          </TooltipTrigger>
          <TooltipContent side="top" sideOffset={4}>
            {actions}
          </TooltipContent>
        </Tooltip>
        <DropdownMenuContent align="end">
          <DropdownMenuItem onSelect={() => start('rename')}>
            <Pencil />
            {rename}
          </DropdownMenuItem>
          {chart.name !== chart.id && (
            <DropdownMenuItem
              onSelect={() => {
                void navigator.clipboard.writeText(chart.id).then(
                  () => toast.success(t('investment.chart.idCopied', 'Chart ID copied')),
                  () =>
                    toast.error(t('investment.chart.copyFailed', 'Could not copy the chart ID.'))
                )
              }}
            >
              <Copy />
              {t('investment.chart.copyId', 'Copy chart ID')}
            </DropdownMenuItem>
          )}
          <DropdownMenuSeparator />
          <DropdownMenuLabel>{t('investment.chart.mode', 'Update mode')}</DropdownMenuLabel>
          <DropdownMenuRadioGroup value={chart.mode}>
            {(['live', 'batch', 'fixed'] as const).map((mode) => (
              <DropdownMenuRadioItem
                key={mode}
                value={mode}
                onSelect={() => {
                  if (mode !== chart.mode) {
                    void save({ action: 'mode', mode })
                  }
                }}
              >
                <span className="grid">
                  <span>{chartModeLabel(t, mode)}</span>
                  <span className="text-2xs text-muted-foreground">{descriptions[mode]}</span>
                </span>
              </DropdownMenuRadioItem>
            ))}
          </DropdownMenuRadioGroup>
          <DropdownMenuSeparator />
          <DropdownMenuItem variant="destructive" onSelect={() => start('delete')}>
            <Trash2 />
            {remove}
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
      {editing && (
        <Dialog open onOpenChange={(open) => !open && !busy && setEditing(undefined)}>
          <DialogContent size="confirm" busy={busy} initialFocus={deleting ? 'cancel' : undefined}>
            <DialogHeader>
              <DialogTitle className="wrap-anywhere">
                {deleting
                  ? t('investment.chart.deleteTitle', 'Delete “{{name}}”?', { name: editing.name })
                  : rename}
              </DialogTitle>
              <DialogDescription>
                {deleting
                  ? t(
                      'investment.chart.deleteHint',
                      'This removes all resolutions and drawings. Citations and Watchlist entries stay. Linked code can recreate this chart until you stop it.'
                    )
                  : t(
                      'investment.chart.renameHint',
                      'The chart ID and existing links stay the same.'
                    )}
              </DialogDescription>
            </DialogHeader>
            <form
              className="grid gap-4"
              onSubmit={(event) => {
                event.preventDefault()
                void save(
                  deleting
                    ? { action: 'delete', expectedCursor: editing.cursor }
                    : { action: 'rename', name: editing.name.trim() }
                )
              }}
            >
              {!deleting && (
                <Input
                  aria-label={t('investment.chart.name', 'Chart name')}
                  maxLength={64}
                  required
                  disabled={busy}
                  value={editing.name}
                  onChange={(event) => setEditing({ ...editing, name: event.target.value })}
                />
              )}
              {failed && (
                <DialogError>
                  {deleting
                    ? t(
                        'investment.chart.deleteFailed',
                        'Could not delete the chart. Pause updates and reopen the menu to retry.'
                      )
                    : t('investment.chart.updateFailed', 'Could not update this chart. Try again.')}
                </DialogError>
              )}
              <DialogFooter>
                <DialogCancel variant="ghost">{t('investment.cancel', 'Cancel')}</DialogCancel>
                <Button
                  type="submit"
                  size="sm"
                  variant={deleting ? 'destructive' : 'default'}
                  disabled={
                    busy ||
                    (!deleting && (!editing.name.trim() || editing.name.trim() === chart.name))
                  }
                >
                  {deleting ? remove : t('investment.chart.saveLabel', 'Save')}
                </Button>
              </DialogFooter>
            </form>
          </DialogContent>
        </Dialog>
      )}
    </>
  )
}
