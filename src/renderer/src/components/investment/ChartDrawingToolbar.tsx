import { useState } from 'react'
import { CopyPlus, Lock, LockOpen, PenLine, Trash2, X } from 'lucide-react'
import { useTranslate } from '@/i18n/use-translate'
import type {
  ChartCommand,
  Drawing,
  DrawingPatch
} from '../../../../shared/rpc-contract/chart-params'
import { Button } from '../ui/button'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuTrigger
} from '../ui/dropdown-menu'
import { Input } from '../ui/input'
import { Popover, PopoverContent, PopoverTrigger } from '../ui/popover'
import { Tooltip, TooltipContent, TooltipTrigger } from '../ui/tooltip'
import { PlotColor } from './ChartStudyStyle'
import { StudyAction, AgentBadge } from './ChartStudyActions'
import { defaultLevels } from './chart-drawing-figures'
import { drawingLabels } from './chart-labels'

function EditLabel({
  drawing,
  update
}: {
  drawing: Drawing
  update: (patch: DrawingPatch) => void
}) {
  const t = useTranslate()
  const [open, setOpen] = useState(false)
  const [label, setLabel] = useState('')
  const [ratios, setRatios] = useState('')
  const fib = drawing.kind === 'fib'
  const levels = ratios.split(',').map((v) => (v.trim() ? Number(v) : Number.NaN))
  const invalid =
    fib &&
    (levels.length > 24 ||
      new Set(levels).size !== levels.length ||
      levels.some((v) => !Number.isFinite(v) || Math.abs(v) > 10))
  const edit = fib
    ? t('investment.chart.editFib', 'Edit label and levels')
    : t('investment.chart.editLabel', 'Edit label')
  return (
    <Popover
      open={open}
      onOpenChange={(next) => {
        if (next) {
          setLabel(drawing.text ?? '')
          setRatios((drawing.levels ?? defaultLevels).join(', '))
        }
        setOpen(next)
      }}
    >
      <Tooltip>
        <TooltipTrigger asChild>
          <PopoverTrigger asChild>
            <Button size="icon-toolbar" variant="ghost" aria-label={edit}>
              <PenLine />
            </Button>
          </PopoverTrigger>
        </TooltipTrigger>
        <TooltipContent side="top" sideOffset={4}>
          {edit}
        </TooltipContent>
      </Tooltip>
      <PopoverContent className="w-72">
        <form
          className="space-y-3 p-3"
          onSubmit={(event) => {
            event.preventDefault()
            if (invalid) {
              return
            }
            update({ text: label.trim(), ...(fib ? { levels } : {}) })
            setOpen(false)
          }}
        >
          <label className="grid gap-1 text-xs">
            {t('investment.chart.drawingLabel', 'Label')}
            <Input
              density="compact"
              value={label}
              maxLength={120}
              onChange={(e) => setLabel(e.target.value)}
            />
          </label>
          {fib && (
            <label className="grid gap-1 text-xs">
              {t('investment.chart.ratios', 'Retracement ratios, separated by commas')}
              <Input
                density="compact"
                value={ratios}
                maxLength={480}
                aria-invalid={invalid}
                onChange={(e) => setRatios(e.target.value)}
              />
              {invalid && (
                <span role="alert" className="text-destructive">
                  {t(
                    'investment.chart.ratioError',
                    'Enter 1 to 24 different numbers from −10 to 10.'
                  )}
                </span>
              )}
            </label>
          )}
          <Button type="submit" size="sm" disabled={invalid}>
            {t('investment.chart.saveLabel', 'Save')}
          </Button>
        </form>
      </PopoverContent>
    </Popover>
  )
}

export function AgentDetails({ drawing }: { drawing: Drawing }) {
  const t = useTranslate()
  const { text, kind, event } = drawing
  return (
    <div className="max-w-72 space-y-1 text-xs wrap-anywhere">
      <div className="flex items-center gap-2">
        <AgentBadge />
        {text || drawingLabels(t, drawing)[kind]}
      </div>
      {event && (
        <>
          <div>
            {event.eventDate}
            {event.text !== text && ` · ${event.text}`}
          </div>
          {event.publishedAt && (
            <div className="text-muted-foreground">
              {t('investment.chart.publishedAt', 'Published {{date}}', { date: event.publishedAt })}
            </div>
          )}
        </>
      )}
    </div>
  )
}

export function ChartDrawingToolbar({
  drawing,
  run,
  layoutRevision,
  close
}: {
  drawing: Drawing
  run: (command: ChartCommand) => void
  layoutRevision: number
  close: () => void
}) {
  const t = useTranslate()
  const { id, author, locked, kind } = drawing
  const update = (patch: DrawingPatch) => run({ action: 'draw-update', id, patch, layoutRevision })
  const color =
    drawing.color ??
    (kind === 'buy' ? 'status-success' : kind === 'sell' ? 'destructive' : 'chart-2')
  const dashed = t('investment.chart.dashed', 'Dashed')
  const solid = t('investment.chart.solid', 'Solid')
  const widthLabel = (width: number) =>
    t('auto.components.browser-pane.markup.widthOption', '{{value0}} px', { value0: width })
  return (
    <div
      data-drawing-toolbar=""
      role="group"
      aria-label={t('investment.chart.selectedDrawing', 'Selected drawing')}
      className="absolute top-9 left-1/2 z-30 flex w-max max-w-full -translate-x-1/2 flex-wrap items-center gap-1 rounded-md border bg-popover p-1 text-popover-foreground shadow-floating"
    >
      {author === 'agent' && (
        <>
          <AgentDetails drawing={drawing} />
          <Button
            size="toolbar"
            variant="outline"
            onClick={() => {
              const { id: _, author: __, ...copy } = drawing
              run({ ...copy, locked: false, layoutRevision })
            }}
          >
            <CopyPlus />
            {t('investment.chart.copyDrawing', 'Copy to my drawings')}
          </Button>
          <Button
            size="toolbar"
            variant="ghost"
            onClick={() => run({ action: 'draw-dismiss', id, layoutRevision })}
          >
            {t('investment.chart.dismissDrawing', 'Dismiss')}
          </Button>
        </>
      )}
      <PlotColor
        label={t('investment.chart.drawingColor', 'Drawing color')}
        value={color}
        onChange={(color) => update({ color })}
      />
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <Button
            size="toolbar"
            variant="ghost"
            aria-label={t('investment.chart.lineWidth', 'Line width')}
          >
            {widthLabel(drawing.width ?? 1)}
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent>
          <DropdownMenuRadioGroup value={String(drawing.width ?? 1)}>
            {[1, 2, 3, 4].map((width) => (
              <DropdownMenuRadioItem
                key={width}
                value={String(width)}
                onSelect={() => update({ width })}
              >
                {widthLabel(width)}
              </DropdownMenuRadioItem>
            ))}
          </DropdownMenuRadioGroup>
        </DropdownMenuContent>
      </DropdownMenu>
      <Button
        size="toolbar"
        variant="ghost"
        aria-pressed={!!drawing.dashed}
        onClick={() => update({ dashed: !drawing.dashed })}
      >
        {drawing.dashed ? dashed : solid}
      </Button>
      <EditLabel drawing={drawing} update={update} />
      <StudyAction
        label={
          locked
            ? t('investment.chart.unlock', 'Unlock drawing')
            : t('investment.chart.lock', 'Lock drawing')
        }
        pressed={!!locked}
        onClick={() => update({ locked: !locked })}
      >
        {locked ? <Lock /> : <LockOpen />}
      </StudyAction>
      <StudyAction
        label={t('investment.chart.deleteDrawing', 'Delete drawing')}
        onClick={() => run({ action: 'draw-delete', id, layoutRevision })}
      >
        <Trash2 />
      </StudyAction>
      <StudyAction label={t('investment.chart.deselect', 'Deselect drawing')} onClick={close}>
        <X />
      </StudyAction>
    </div>
  )
}
