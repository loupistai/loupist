import { useLayoutEffect, useRef, useState } from 'react'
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
import type { ParsedPriceSeriesResult, LocalPriceSeries } from './local-price-series-parser'

async function parseFile(file: File, signal: AbortSignal) {
  const worker = new Worker(new URL('./chart-import.worker.ts', import.meta.url), {
    type: 'module'
  })
  try {
    return await new Promise<ParsedPriceSeriesResult>((resolve, reject) => {
      signal.addEventListener('abort', () => reject(new Error('Import canceled')), { once: true })
      worker.onmessage = ({ data }) => resolve(data)
      worker.onmessageerror = worker.onerror = reject
      worker.postMessage(file)
    })
  } finally {
    worker.terminate()
  }
}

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
  const active = useRef<AbortController | null>(null)
  useLayoutEffect(
    () => () => {
      active.current?.abort()
      active.current = null
    },
    [selector, model.scope.chartDirectory]
  )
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
    const owner = active.current
    if (!api || !owner || owner.signal.aborted) {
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
      if (!owner.signal.aborted) {
        model.openObject({ kind: 'chart', objectId })
      }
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
    if (file.size > 32 * 1024 * 1024) {
      setError(t('investment.chart.large', 'File exceeds 32 MiB.'))
      return
    }
    setError('')
    active.current?.abort()
    const owner = new AbortController()
    active.current = owner
    try {
      const [series, { objects, scopeKey }] = await Promise.all([
        parseFile(file, owner.signal),
        api.chart({ selector, objectId: 'list', command: { action: 'list' } })
      ])
      if (owner.signal.aborted) {
        return
      }
      if (!series.ok) {
        setError(
          series.code === 'expected'
            ? t('investment.chart.expected', 'Expected 1–100,000 daily rows with date and close.')
            : series.code === 'invalid'
              ? t(
                  'investment.chart.invalidPriceRow',
                  'Check row {{row}}. Use ascending YYYY-MM-DD dates, a closing price and valid price bounds.',
                  { row: series.row }
                )
              : t('investment.chart.badFile', 'Invalid daily CSV or JSON.')
        )
        return
      }
      const { objectId } = series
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
      if (owner.signal.aborted) {
        return
      }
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
      if (!owner.signal.aborted) {
        owner.abort()
        failed()
      }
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
