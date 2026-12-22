import { maxChartStudies } from '../../../../shared/rpc-contract/chart-params'
import { memo, useRef, useState } from 'react'
import { usesVolumeAxis } from './chart-panes'
import { ChartStudyValues } from './ChartStudyValues'
import {
  ChevronsDownUp,
  ChevronsUpDown,
  ChevronDown,
  ChevronUp,
  CopyPlus,
  Code2,
  Ellipsis,
  Eye,
  EyeOff,
  Maximize2,
  Minimize2,
  PanelRight,
  Quote,
  RotateCcw,
  SlidersHorizontal,
  X
} from 'lucide-react'
import { useTranslate } from '@/i18n/use-translate'
import type { ChartCoverage, ChartView } from '../../../../shared/chart'
import {
  activePlots,
  plotStyle,
  visibleValuePlots,
  type StudyInstance
} from '../../../../shared/chart-compute'
import type { ChartScriptTarget } from './chart-script-editor'
import type { ChartCommand, ChartLayout } from '../../../../shared/rpc-contract/chart-params'
import { Button } from '../ui/button'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger
} from '../ui/dropdown-menu'
import { Tooltip, TooltipContent, TooltipTrigger } from '../ui/tooltip'
import { AgentBadge, PaneActions, StudyAction } from './ChartStudyActions'
import {
  defaultSettings,
  duplicateStudy,
  studyDisplayName,
  studyUnavailable,
  studyVisible,
  type ChartReadout,
  type RunChart
} from './chart-studies'
import { studyColor, type PaneBounds } from './chart-viewport'

export const ChartStudyLegends = memo(function ChartStudyLegends({
  tf,
  studies,
  totalStudies,
  layoutRevision,
  captured,
  coverage,
  panes,
  store,
  maximized,
  pinned,
  layout,
  changeLayout,
  run,
  onError,
  edit,
  editScript,
  inspect,
  cite
}: Pick<ChartView, 'tf' | 'studies' | 'layoutRevision'> & {
  totalStudies: number
  captured: boolean
  coverage: ChartCoverage
  panes: Record<string, PaneBounds>
  store: ChartReadout['store']
  maximized?: string
  pinned: boolean
  layout: ChartLayout
  changeLayout: (patch: ChartLayout) => void
  run: RunChart
  onError: (message: string) => void
  edit: (study: StudyInstance) => void
  editScript: (target: ChartScriptTarget) => void
  inspect: () => void
  cite: (timestamp: number) => void
}) {
  const t = useTranslate()
  const [busy, setBusy] = useState(false)
  const menuBar = useRef<number | undefined>(undefined)
  const subPanes = studies.filter((s) => s.paneId !== 'candle_pane' && !!panes[s.paneId])
  const overlay = studies.filter(
    (s) =>
      s.paneId === 'candle_pane' || s.paneId === layout.leftAxis || (!maximized && !panes[s.paneId])
  )
  const more = t('investment.study.more', 'More actions')
  function apply(command: ChartCommand) {
    if (busy) {
      return
    }
    setBusy(true)
    const complete = () => setBusy(false)
    run(command, complete, (message) => {
      complete()
      onError(message)
    })
  }
  function remove(id: string) {
    apply({ action: 'study-remove', id, layoutRevision })
  }
  function row(study: StudyInstance) {
    const { id, origin } = study
    const name = studyDisplayName(study, t)
    const left = study.paneId === layout.leftAxis
    const primary =
      activePlots(study).find((p) => p.kind === 'plot') ??
      (origin.kind === 'script' ? origin.manifest.plots.find((p) => p.kind !== 'fill') : undefined)
    const [first] = visibleValuePlots(study)
    const shown = studyVisible(study, tf) && !!first
    const status =
      pinned && !captured
        ? t('investment.study.notCaptured', 'Values not captured')
        : studyUnavailable(t, study, coverage)
    const settings = t('investment.study.settings', '{{name}} settings', { name })
    const toggle = shown
      ? t('investment.study.hide', 'Hide {{name}}', { name })
      : t('investment.study.show', 'Show {{name}}', { name })
    return (
      <div
        key={id}
        data-study-id={id}
        role="group"
        aria-label={name}
        className="pointer-events-auto flex h-6 w-fit max-w-full items-center gap-1.5 rounded-md bg-background/85 px-1.5 text-2xs whitespace-nowrap hover:bg-background focus-within:bg-background"
      >
        {first && (
          <span
            aria-hidden="true"
            className="h-0.5 w-3 shrink-0 rounded-full"
            style={{ background: studyColor(plotStyle(study, first).color) }}
          />
        )}
        {pinned ? (
          <span className="truncate font-medium">{name}</span>
        ) : (
          <Button
            variant="ghost-inset"
            size="xs-tight"
            className="min-w-0 shrink"
            disabled={busy}
            onClick={() => edit(study)}
          >
            <span className={shown && !status ? 'truncate' : 'truncate text-muted-foreground'}>
              {name}
            </span>
          </Button>
        )}
        {(left || usesVolumeAxis(study)) && (
          <span className="text-muted-foreground">
            {t('investment.chart.leftAxis', 'Left axis')}
          </span>
        )}
        {study.author === 'agent' && <AgentBadge />}
        {status ? (
          <span className="truncate text-muted-foreground">{status}</span>
        ) : shown && first ? (
          <ChartStudyValues study={study} store={store} />
        ) : (
          <EyeOff className="size-3 shrink-0 text-muted-foreground" />
        )}
        {!pinned && (
          <div className="flex shrink-0 items-center">
            <StudyAction
              label={toggle}
              disabled={busy}
              onClick={() =>
                apply({
                  action: 'study-update',
                  id,
                  layoutRevision,
                  patch: shown
                    ? { visible: false }
                    : {
                        visible: true,
                        styles:
                          !first && primary
                            ? {
                                [primary.key]: {
                                  visible: true,
                                  opacity: plotStyle(study, primary).opacity || 1
                                }
                              }
                            : undefined,
                        timeframes:
                          study.timeframes?.length && !study.timeframes.includes(tf)
                            ? [...study.timeframes, tf]
                            : study.timeframes
                      }
                })
              }
            >
              {shown ? <Eye className="size-3.5" /> : <EyeOff className="size-3.5" />}
            </StudyAction>
            <StudyAction label={settings} disabled={busy} onClick={() => edit(study)}>
              <SlidersHorizontal className="size-3.5" />
            </StudyAction>
            {origin.kind === 'script' && origin.source && (
              <StudyAction
                label={t('investment.script.edit', 'Edit {{name}} code', { name })}
                disabled={busy}
                onClick={() =>
                  editScript({
                    slug: origin.slug,
                    versionHash: origin.versionHash,
                    source: origin.source,
                    id
                  })
                }
              >
                <Code2 className="size-3.5" />
              </StudyAction>
            )}
            <DropdownMenu
              onOpenChange={(open) => {
                if (open) {
                  const { timestamp, bars } = store.getState()
                  menuBar.current = timestamp ?? bars?.at(-1)?.timestamp
                }
              }}
            >
              <Tooltip>
                <TooltipTrigger asChild>
                  <DropdownMenuTrigger asChild>
                    <Button
                      size="icon-xs"
                      variant="ghost-muted-inset"
                      aria-label={more}
                      disabled={busy}
                    >
                      <Ellipsis className="size-3.5" />
                    </Button>
                  </DropdownMenuTrigger>
                </TooltipTrigger>
                <TooltipContent side="top" sideOffset={4}>
                  {more}
                </TooltipContent>
              </Tooltip>
              <DropdownMenuContent align="start">
                <DropdownMenuItem
                  disabled={totalStudies >= maxChartStudies}
                  onSelect={() => apply(duplicateStudy(study, layoutRevision))}
                >
                  <CopyPlus />
                  {t('investment.study.duplicate', 'Duplicate')}
                </DropdownMenuItem>
                {study.paneId !== 'candle_pane' && (
                  <PaneActions
                    id={study.paneId}
                    layout={layout}
                    changeLayout={changeLayout}
                    canResize={!maximized && !!panes[study.paneId]}
                  />
                )}
                <DropdownMenuItem onSelect={inspect}>
                  <PanelRight />
                  {t('investment.study.data', 'Data window')}
                </DropdownMenuItem>
                <DropdownMenuItem
                  onSelect={() => {
                    if (menuBar.current !== undefined) {
                      cite(menuBar.current)
                    }
                  }}
                >
                  <Quote />
                  {t('investment.study.cite', 'Cite this bar')}
                </DropdownMenuItem>
                <DropdownMenuItem
                  onSelect={() =>
                    apply({
                      action: 'study-update',
                      id,
                      layoutRevision,
                      patch: defaultSettings(study)
                    })
                  }
                >
                  <RotateCcw />
                  {t('investment.study.reset', 'Reset defaults')}
                </DropdownMenuItem>
              </DropdownMenuContent>
            </DropdownMenu>
            <StudyAction
              label={t('investment.study.remove', 'Remove {{name}}', { name })}
              disabled={busy}
              onClick={() => remove(id)}
            >
              <X className="size-3.5" />
            </StudyAction>
          </div>
        )}
      </div>
    )
  }

  return (
    <div className="pointer-events-none absolute inset-0 z-20 overflow-hidden">
      {Object.entries(panes).map(([paneId, bounds]) => {
        if (maximized && maximized !== paneId) {
          return null
        }
        const price = paneId === 'candle_pane'
        const index = subPanes.findIndex((s) => s.paneId === paneId)
        const study = subPanes[index]
        if (!price && !study) {
          return null
        }
        const move = (direction: 'up' | 'down') =>
          apply({ action: 'study-move', id: study.id, direction, layoutRevision })
        const large = maximized === paneId
        const entry = layout.panes?.find((p) => p.id === paneId)
        const collapse = () =>
          changeLayout({
            panes: [
              ...(layout.panes ?? []).filter((p) => p.id !== paneId),
              { ...entry, id: paneId, collapsed: !entry?.collapsed }
            ]
          })
        return (
          <div
            key={paneId}
            data-study-pane={paneId}
            className="absolute flex items-start justify-between gap-1 px-1.5 pt-1"
            style={{ ...bounds, maxHeight: Math.max(28, bounds.height * 0.55) }}
          >
            <div className="pointer-events-auto max-h-full min-w-0 overflow-x-hidden overflow-y-auto scrollbar-sleek">
              {price ? overlay.map(row) : row(study)}
            </div>
            {(!price || large || subPanes.length > 0) && (
              <div className="pointer-events-auto flex shrink-0 items-center rounded-md bg-background/80">
                {!price && !pinned && !large && (
                  <>
                    <StudyAction
                      label={t('investment.study.up', 'Move pane up')}
                      disabled={busy || index === 0}
                      onClick={() => move('up')}
                    >
                      <ChevronUp className="size-3.5" />
                    </StudyAction>
                    <StudyAction
                      label={t('investment.study.down', 'Move pane down')}
                      disabled={busy || index === subPanes.length - 1}
                      onClick={() => move('down')}
                    >
                      <ChevronDown className="size-3.5" />
                    </StudyAction>
                  </>
                )}
                {!price && !large && (
                  <StudyAction
                    label={
                      entry?.collapsed
                        ? t('investment.chart.expand', 'Expand pane')
                        : t('investment.chart.collapse', 'Collapse pane')
                    }
                    onClick={collapse}
                  >
                    {entry?.collapsed ? (
                      <ChevronsUpDown className="size-3.5" />
                    ) : (
                      <ChevronsDownUp className="size-3.5" />
                    )}
                  </StudyAction>
                )}
                <StudyAction
                  label={
                    large
                      ? t('investment.study.restore', 'Restore panes')
                      : t('investment.study.maximize', 'Maximize pane')
                  }
                  onClick={() => changeLayout({ maximized: large ? undefined : paneId })}
                >
                  {large ? <Minimize2 className="size-3.5" /> : <Maximize2 className="size-3.5" />}
                </StudyAction>
                {!price && !pinned && (
                  <StudyAction
                    label={t('investment.study.closePane', 'Close pane')}
                    disabled={busy}
                    onClick={() => remove(study.id)}
                  >
                    <X className="size-3.5" />
                  </StudyAction>
                )}
              </div>
            )}
          </div>
        )
      })}
    </div>
  )
})
