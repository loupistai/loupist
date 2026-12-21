import { useEffect, useId, useRef, useState } from 'react'
import { RotateCcw } from 'lucide-react'
import { useTranslate } from '@/i18n/use-translate'
import type { ChartCoverage, ChartSignalLink } from '../../../../shared/chart'
import {
  averageType,
  patchStudy,
  instanceSpec,
  type StudyInstance
} from '../../../../shared/chart-compute'
import { intervals } from '../../../../shared/rpc-contract/chart-params'
import { Button } from '../ui/button'
import { Checkbox } from '../ui/checkbox'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle
} from '../ui/dialog'
import { DialogCancel, DialogError, DialogWarning } from '../ui/dialog-parts'
import { Input } from '../ui/input'
import { Label } from '../ui/label'
import { StudyInputs } from './ChartStudyInputs'
import { Switch } from '../ui/switch'
import { Tabs, TabsList, TabsContent, TabsTrigger } from '../ui/tabs'
import {
  defaultSettings,
  invalidSettings,
  studyName,
  studySettings,
  studyUnavailable,
  type RunChart
} from './chart-studies'
import { ChartStudyStyle } from './ChartStudyStyle'
import { AgentBadge } from './ChartStudyActions'
import { ChartSignalSettings, type SignalChoice } from './ChartSignalSettings'

function StudyVisibility({
  study,
  change
}: {
  study: StudyInstance
  change: (next: StudyInstance) => void
}) {
  const t = useTranslate()
  const selected = study.timeframes?.length ? study.timeframes : [...intervals]
  return (
    <div className="space-y-4 py-3">
      <Label className="justify-between">
        {t('investment.study.visible', 'Show on chart')}
        <Switch
          checked={study.visible}
          onCheckedChange={(visible) => change({ ...study, visible })}
        />
      </Label>
      <fieldset className="space-y-3">
        <legend className="text-sm font-medium">
          {t('investment.study.timeframes', 'Visible intervals')}
        </legend>
        <div className="grid grid-cols-4 gap-3">
          {intervals.map((tf) => (
            <Label key={tf} variant="control">
              <Checkbox
                checked={selected.includes(tf)}
                disabled={selected.length === 1 && selected[0] === tf}
                onCheckedChange={(checked) => {
                  const active = intervals.filter((v) =>
                    v === tf ? checked === true : selected.includes(v)
                  )
                  change({ ...study, timeframes: active.length === intervals.length ? [] : active })
                }}
              />
              <span className="font-mono text-xs">{tf}</span>
            </Label>
          ))}
        </div>
        <Button
          size="toolbar"
          variant="outline"
          type="button"
          disabled={selected.length === intervals.length}
          onClick={() => change({ ...study, timeframes: [] })}
        >
          {t('investment.study.allIntervals', 'Select all intervals')}
        </Button>
      </fieldset>
    </div>
  )
}

export default function ChartStudySettings({
  study,
  chartId,
  workspace,
  signalLink,
  timeframe,
  coverage,
  layoutRevision,
  stale,
  run,
  preview,
  close
}: {
  study: StudyInstance
  chartId?: string
  workspace: string
  signalLink?: ChartSignalLink
  timeframe?: string
  coverage: ChartCoverage
  layoutRevision: number
  stale: boolean
  run: RunChart
  preview: (next: StudyInstance) => void
  close: () => void
}) {
  const t = useTranslate()
  const labelId = useId()
  const [draft, setDraft] = useState(study)
  const [signal, setSignal] = useState<SignalChoice | null>()
  const outputs =
    study.origin.kind === 'script' && timeframe
      ? study.origin.manifest.plots.filter((plot) => plot.kind === 'signal')
      : []
  const [busy, setBusy] = useState(false)
  const [invalid, setInvalid] = useState(false)
  const [error, setError] = useState('')
  const timer = useRef<number | undefined>(undefined)
  const spec = instanceSpec(draft)
  const unavailable = studyUnavailable(t, draft, coverage)
  useEffect(() => () => window.clearTimeout(timer.current), [])
  function change(next: StudyInstance, debounce = false) {
    setDraft(next)
    setError('')
    window.clearTimeout(timer.current)
    try {
      const checked = patchStudy(study, studySettings(next), averageType(next.origin.type))
      setInvalid(false)
      if (debounce) {
        timer.current = window.setTimeout(() => preview(checked), 100)
      } else {
        preview(checked)
      }
    } catch {
      setInvalid(true)
    }
  }
  const problem = stale
    ? t(
        'investment.study.changed',
        'The chart or template changed. Close this dialog and review the changes.'
      )
    : invalid
      ? invalidSettings(t, draft)
      : error
  return (
    <Dialog open onOpenChange={(open) => !open && !busy && close()}>
      <DialogContent
        surface={outputs.length ? 'security' : undefined}
        size="form"
        busy={busy}
        phoneSheet
        scrollable
        livePreview
        className="sm:left-6 sm:translate-x-0"
        onOpenAutoFocus={(event) => {
          const field =
            event.target instanceof HTMLElement &&
            event.target.querySelector<HTMLElement>(
              '[data-study-inputs] input, [data-study-inputs] button'
            )
          if (field) {
            event.preventDefault()
            field.focus({ preventScroll: true })
            if (field instanceof HTMLInputElement) {
              field.select()
            }
          }
        }}
      >
        <DialogHeader>
          <DialogTitle>
            <span className="flex items-center gap-2">
              {studyName(t, spec)}
              {study.author === 'agent' && <AgentBadge />}
            </span>
          </DialogTitle>
          <DialogDescription>
            {study.author === 'agent' && !study.adoptedByUser
              ? t(
                  'investment.study.adopt',
                  'Applying changes makes this indicator yours. Agents can no longer edit it.'
                )
              : t('investment.study.preview', 'Preview changes on the chart before applying.')}
          </DialogDescription>
        </DialogHeader>
        <form
          className="space-y-3"
          noValidate
          onSubmit={(e) => {
            e.preventDefault()
            if (busy || stale || invalid) {
              return
            }
            setBusy(true)
            window.clearTimeout(timer.current)
            run(
              {
                action: 'study-update',
                id: study.id,
                patch: studySettings(draft),
                averageType:
                  draft.origin.type !== study.origin.type
                    ? averageType(draft.origin.type)
                    : undefined,
                layoutRevision,
                signal
              },
              close,
              (message) => {
                setBusy(false)
                setError(message)
              }
            )
          }}
        >
          <Tabs defaultValue="inputs">
            <TabsList size="sm" className="w-full">
              <TabsTrigger value="inputs">{t('investment.study.inputs', 'Inputs')}</TabsTrigger>
              <TabsTrigger value="style">{t('investment.study.style', 'Style')}</TabsTrigger>
              <TabsTrigger value="visibility">
                {t('investment.study.visibility', 'Visibility')}
              </TabsTrigger>
              {outputs.length > 0 && (
                <TabsTrigger value="signals">
                  {t('investment.study.signals', 'Signals')}
                </TabsTrigger>
              )}
            </TabsList>
            <div className="max-h-[50dvh] min-h-48 overflow-y-auto p-1 scrollbar-sleek">
              <TabsContent value="inputs">
                <div data-study-inputs="" className="space-y-3 py-2">
                  <StudyInputs
                    draft={draft}
                    change={change}
                    single={!study.params.length2 && !study.params.length3}
                  />
                  <div className="flex items-center justify-between gap-3 border-t pt-3">
                    <Label htmlFor={labelId}>{t('investment.study.label', 'Display name')}</Label>
                    <Input
                      id={labelId}
                      density="compact"
                      className="h-8 w-40"
                      value={draft.label ?? ''}
                      placeholder={
                        spec.type === 'SCRIPT' ? spec.name : spec.type.replaceAll('_', ' ')
                      }
                      maxLength={64}
                      onChange={(e) => change({ ...draft, label: e.target.value }, true)}
                    />
                  </div>
                </div>
              </TabsContent>
              <TabsContent value="style">
                <ChartStudyStyle
                  study={draft}
                  update={(key, patch) =>
                    change({
                      ...draft,
                      styles: { ...draft.styles, [key]: { ...draft.styles[key], ...patch } }
                    })
                  }
                />
              </TabsContent>
              <TabsContent value="visibility">
                <StudyVisibility study={draft} change={change} />
              </TabsContent>
              {outputs.length > 0 && timeframe && (
                <TabsContent value="signals">
                  <ChartSignalSettings
                    key={JSON.stringify([workspace, chartId])}
                    chartId={chartId}
                    workspace={workspace}
                    outputs={outputs}
                    tf={signal === undefined ? (signalLink?.tf ?? timeframe) : timeframe}
                    value={signal === undefined ? signalLink : signal}
                    change={setSignal}
                  />
                </TabsContent>
              )}
            </div>
          </Tabs>
          {problem ? (
            <DialogError>{problem}</DialogError>
          ) : (
            unavailable && <DialogWarning>{unavailable}</DialogWarning>
          )}
          <DialogFooter
            start={
              <Button
                type="button"
                variant="ghost"
                size="sm"
                disabled={busy}
                onClick={() => change(patchStudy(draft, defaultSettings(draft)))}
              >
                <RotateCcw />
                {t('investment.study.reset', 'Reset defaults')}
              </Button>
            }
          >
            <DialogCancel variant="ghost">{t('investment.cancel', 'Cancel')}</DialogCancel>
            <Button type="submit" size="sm" disabled={busy || invalid || stale}>
              {t('investment.study.apply', 'Apply')}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  )
}
