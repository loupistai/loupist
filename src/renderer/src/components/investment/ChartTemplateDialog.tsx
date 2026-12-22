import { useId, useState } from 'react'
import { useTranslate } from '@/i18n/use-translate'
import type { ChartCoverage, ChartState, ChartTemplate } from '../../../../shared/chart'
import { Button } from '../ui/button'
import { Input } from '../ui/input'
import { Label } from '../ui/label'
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
  hasVisiblePlots,
  studySummary,
  studyUnavailable,
  studyVisible,
  type RunChart
} from './chart-studies'

export type TemplateEdit = {
  layoutRevision: number
  templateVersion?: number
} & (
  | { action: 'template-save' }
  | { action: 'template-apply' | 'template-delete'; item: ChartTemplate }
)

export function ChartTemplateDialog({
  edit,
  state,
  coverage,
  run,
  complete,
  cancel
}: {
  edit: TemplateEdit
  state: ChartState
  coverage: ChartCoverage
  run: RunChart
  complete: () => void
  cancel: () => void
}) {
  const t = useTranslate()
  const inputId = useId()
  const [value, setValue] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const { action, layoutRevision, templateVersion } = edit
  const save = action === 'template-save'
  const remove = action === 'template-delete'
  const name = save ? value.trim() : edit.item.name
  const duplicate = save && state.templates?.some((s) => s.name === name)
  const stale =
    state.layoutRevision !== layoutRevision || (!save && state.templateVersion !== templateVersion)
  const studies = save ? state.studies : edit.item.studies
  const title = save
    ? t('investment.study.saveTemplate', 'Save template')
    : remove
      ? t('investment.study.deleteTemplate', 'Delete template “{{name}}”', { name })
      : t('investment.study.applyTemplate', 'Apply template “{{name}}”', { name })
  const problem = stale
    ? t(
        'investment.study.changed',
        'The chart or template changed. Close this dialog and review the changes.'
      )
    : duplicate
      ? t('investment.study.duplicateName', 'This template name is already in use.')
      : error
  return (
    <Dialog open onOpenChange={(open) => !open && !busy && cancel()}>
      <DialogContent
        size="form"
        busy={busy}
        initialFocus={remove ? 'cancel' : undefined}
        scrollable
      >
        <DialogHeader>
          <DialogTitle className="wrap-anywhere">{title}</DialogTitle>
          <DialogDescription>
            {remove
              ? t(
                  'investment.study.deleteHint',
                  'This removes the template from this workspace. Charts already using it stay unchanged.'
                )
              : save
                ? t(
                    'investment.chart.saveLayoutHint',
                    'Save the indicators, pane layout, chart type and price scale for charts in this workspace.'
                  )
                : edit.item.layout
                  ? t(
                      'investment.chart.applyLayoutHint',
                      'Replace the indicators, pane layout, chart type and price scale. Prices, drawings and citations stay unchanged.'
                    )
                  : t(
                      'investment.study.applyHint',
                      'Replace the current indicators with this set. Prices, drawings and citations stay unchanged.'
                    )}
          </DialogDescription>
        </DialogHeader>
        <form
          className="space-y-3"
          onSubmit={(e) => {
            e.preventDefault()
            if (!name || duplicate || busy || stale) {
              return
            }
            setBusy(true)
            setError('')
            run(
              save
                ? { action, name, layoutRevision }
                : { action, name, layoutRevision, templateVersion },
              complete,
              (message) => {
                setBusy(false)
                setError(message)
              }
            )
          }}
        >
          {save && (
            <div className="space-y-2">
              <Label htmlFor={inputId}>{t('investment.study.templateName', 'Template name')}</Label>
              <Input
                id={inputId}
                value={value}
                onChange={(e) => {
                  setValue(e.target.value)
                  setError('')
                }}
                maxLength={64}
                aria-invalid={duplicate}
                disabled={busy}
                required
              />
            </div>
          )}
          {!save && !remove && (
            <p className="text-xs wrap-anywhere text-muted-foreground">
              {t('investment.study.current', 'On chart now')} ·{' '}
              {state.studies.map(studySummary).join(', ') || '—'}
            </p>
          )}
          <ul className="max-h-48 overflow-auto rounded-md border px-3 py-1 text-xs scrollbar-sleek">
            {studies.map((study) => (
              <li key={study.id} className="flex items-center gap-2 py-1">
                <span className="flex-1 wrap-anywhere">{studySummary(study)}</span>
                <span className="text-muted-foreground">
                  {studyUnavailable(t, study, coverage) ??
                    ((!studyVisible(study, state.tf) || !hasVisiblePlots(study)) &&
                      t('investment.study.hidden', 'Hidden'))}
                </span>
              </li>
            ))}
            {!studies.length && (
              <li className="py-1 text-muted-foreground">
                {t('investment.study.noIndicators', 'No indicators')}
              </li>
            )}
          </ul>
          {problem && <DialogError>{problem}</DialogError>}
          <DialogFooter>
            <DialogCancel variant="ghost">{t('investment.cancel', 'Cancel')}</DialogCancel>
            <Button
              type="submit"
              size="sm"
              variant={remove ? 'destructive' : 'default'}
              disabled={!name || duplicate || busy || stale}
            >
              {save
                ? t('investment.study.save', 'Save')
                : remove
                  ? t('investment.study.delete', 'Delete')
                  : t('investment.study.apply', 'Apply')}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  )
}
