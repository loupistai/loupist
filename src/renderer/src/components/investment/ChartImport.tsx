import { useState } from 'react'
import { useTranslate } from '@/i18n/use-translate'
import type { DesktopAssets } from '../../../../shared/desktop-assets'
import { Button } from '../ui/button'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle
} from '../ui/dialog'
import { DialogCancel } from '../ui/dialog-parts'
import type { InvestmentModel } from './investment-context'
import { parseLocalPriceSeries, type LocalPriceSeries } from './local-price-series-parser'

type Conflict = {
  scopeKey: string
  series: LocalPriceSeries
  copyId: string
  cursor: number
}

export function useChartImport(
  model: InvestmentModel,
  api: DesktopAssets | undefined,
  selector: string,
  setError: (message: string) => void
) {
  const t = useTranslate()
  const [conflict, setConflict] = useState<Conflict>()
  const [busy, setBusy] = useState(false)
  const failed = () =>
    setError(
      t(
        'investment.chart.importFailed',
        'Could not import this chart. Check the file and try again.'
      )
    )

  async function save(
    series: LocalPriceSeries,
    objectId: string,
    expectedCursor: number,
    expectedScope: string
  ) {
    if (!api) {
      return
    }
    setBusy(true)
    try {
      await api.chart({
        selector,
        objectId,
        expectedScope,
        command: {
          action: 'load',
          mode: 'fixed',
          tf: '1D',
          source: series.source,
          bars: series.bars,
          expectedCursor,
          replace: true
        }
      })
      model.openObject({ kind: 'chart', objectId })
    } catch (error) {
      if (error instanceof Error && error.message.includes('Chart changed before import')) {
        setError(
          t(
            'investment.chart.importChanged',
            'The chart changed. Open the file again to review it.'
          )
        )
      } else {
        failed()
      }
    }
    setBusy(false)
    setConflict(undefined)
  }

  async function load(file: File) {
    if (!api || busy) {
      return
    }
    if (file.size > 2 * 1024 * 1024) {
      setError(t('investment.chart.large', 'File exceeds 2 MiB.'))
      return
    }
    setError('')
    try {
      const series = parseLocalPriceSeries(file.name, await file.text())
      if (!series.ok) {
        setError(series.error)
        return
      }
      const { objectId } = series
      const { objects, scopeKey } = await api.chart({
        selector,
        objectId,
        command: { action: 'list' }
      })
      if (!objects.includes(objectId)) {
        await save(series, objectId, 0, scopeKey)
        return
      }
      const { state } = await api.chart({
        selector,
        objectId,
        expectedScope: scopeKey,
        command: { action: 'read-selection' }
      })
      if (!state) {
        failed()
        return
      }
      const used = new Set(objects)
      let index = 2
      while (used.has(`${objectId} (${index})`)) {
        index++
      }
      setConflict({ scopeKey, series, cursor: state.cursor, copyId: `${objectId} (${index})` })
    } catch {
      failed()
    }
  }

  const confirmation = conflict && (
    <Dialog open onOpenChange={(open) => !open && !busy && setConflict(undefined)}>
      <DialogContent size="confirm" initialFocus="cancel" busy={busy}>
        <DialogHeader>
          <DialogTitle className="wrap-anywhere" size="compact">
            {t('investment.chart.importConflict', 'A chart named “{{name}}” already exists', {
              name: conflict.series.objectId
            })}
          </DialogTitle>
          <DialogDescription size="compact">
            {t(
              'investment.chart.replaceWarning',
              'Replacing this chart turns it into a Fixed snapshot. It removes other resolutions, drawings, the selection and signal links. Saved citations remain available.'
            )}
          </DialogDescription>
        </DialogHeader>
        <DialogFooter>
          <DialogCancel variant="ghost">{t('investment.cancel', 'Cancel')}</DialogCancel>
          <Button
            variant="destructive"
            disabled={busy}
            onClick={() =>
              void save(
                conflict.series,
                conflict.series.objectId,
                conflict.cursor,
                conflict.scopeKey
              )
            }
          >
            {t('investment.chart.replace', 'Replace chart')}
          </Button>
          <Button
            disabled={busy}
            onClick={() => void save(conflict.series, conflict.copyId, 0, conflict.scopeKey)}
          >
            {t('investment.chart.keepBoth', 'Keep both')}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
  return { load, confirmation }
}
