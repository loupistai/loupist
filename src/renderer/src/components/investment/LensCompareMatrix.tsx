// @protected-copy scope=file
import { useMemo, useState } from 'react'
import { Plus } from 'lucide-react'
import { toast } from 'sonner'
import { useIntlLocale, useTranslate } from '@/i18n/use-translate'
import { createNonSecureContextUuid } from '../../../../shared/identifiers/non-secure-context-uuid'
import {
  decimalPredicate,
  type EntityRef,
  type PortableDimension
} from '../../../../shared/loupist/lens-wiki'
import { adjusted } from '../../../../shared/loupist/lens'
import { Badge } from '../ui/badge'
import { Button } from '../ui/button'
import { Input } from '../ui/input'
import { Label } from '../ui/label'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '../ui/select'
import { Switch } from '../ui/switch'
import { LensStatus } from './LensStatus'
import { describeDimension } from './LensChecks'
import {
  metricName,
  PeerEntry,
  peerList,
  Reading,
  useComparisons,
  type CompareProps
} from './LensPeerFigures'

export function LensCompareMatrix({ detail, request, refresh, readOnly }: CompareProps) {
  const t = useTranslate()
  const locale = useIntlLocale()
  const [latest, setLatest] = useState(false)
  const [start, setStart] = useState(0)
  const [chosen, setChosen] = useState<string[]>()
  const [op, setOp] = useState('contested')
  const [threshold, setThreshold] = useState('')
  const [failure, setFailure] = useState(false)
  const [busy, setBusy] = useState(false)
  const available = useMemo(() => peerList(detail), [detail])
  const peers = useMemo(() => {
    const selected = chosen?.flatMap((key) => available.get(key) ?? [])
    return selected?.length ? selected : [...available.values()].slice(0, 32)
  }, [available, chosen])
  const predicate = decimalPredicate.safeParse(
    op === 'contested' ? { op } : { op, decimal: threshold.trim() }
  )
  const state = useComparisons(request, detail, peers, latest, start)
  const result = state?.result
  const binding = result?.worldBindingStatus ?? detail.worldBindingStatus
  async function addCheck(entity: EntityRef, dimension: PortableDimension) {
    if (!predicate.success) {
      return
    }
    setBusy(true)
    setFailure(false)
    try {
      const label = [entity.name, metricName(dimension.metric, locale)].join(' · ')
      await request({
        action: 'check.upsert',
        id: detail.page.id,
        input: {
          id: createNonSecureContextUuid(),
          label: label.length > 256 ? entity.name : label,
          target: { kind: 'metric', entity, dimension },
          triggerWhen: predicate.data
        }
      })
      toast.success(t('investment.lens.checkAdded', 'Check added'))
      refresh()
    } catch {
      setFailure(true)
    }
    setBusy(false)
  }
  return (
    <section data-world-lens-compare="true" className="min-w-0 space-y-3 text-xs">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 className="text-sm font-medium">
          {t('investment.lens.matrix', 'Compare peers')} · {peers.length}/32
        </h3>
        <Label variant="settings">
          {t('investment.lens.exact', 'Exact match')}
          <Switch
            size="compact"
            checked={latest}
            aria-label={t('investment.lens.latest', 'Latest period')}
            onCheckedChange={(next) => {
              setLatest(next)
              setStart(0)
            }}
          />
          {t('investment.lens.latest', 'Latest period')}
        </Label>
      </div>
      <p className="text-muted-foreground">
        {latest
          ? t(
              'investment.lens.unaligned',
              'Latest completed periods may differ across peers. Currencies stay separate.'
            )
          : t(
              'investment.lens.aligned',
              'Rows match the same period, currency, unit, scope, basis and share class.'
            )}
      </p>
      <div className="flex flex-wrap items-center gap-1.5">
        {[...available].map(([key, peer]) => {
          const selected = peers.includes(peer)
          return (
            <Button
              key={key}
              variant={selected ? 'secondary' : 'outline'}
              size="xs"
              aria-pressed={selected}
              className="max-w-full"
              disabled={selected ? peers.length === 1 : peers.length === 32}
              onClick={() => {
                setStart(0)
                setChosen(
                  (selected ? peers.filter((p) => p !== peer) : [...peers, peer]).map((p) =>
                    JSON.stringify(p)
                  )
                )
              }}
            >
              <bdi className="truncate">{peer.name}</bdi>
            </Button>
          )
        })}
        {!readOnly && <PeerEntry detail={detail} request={request} refresh={refresh} />}
      </div>
      {binding &&
        binding.status !== 'ok' &&
        detail.worldBindingStatus?.status !== binding.status && (
          <LensStatus degraded={binding} refresh={refresh} />
        )}
      {!peers.length ? (
        <p className="text-muted-foreground">
          {t(
            'investment.lens.needPeers',
            'Add a peer by name or ask your agent to link entities to this page.'
          )}
        </p>
      ) : !state ? (
        <p className="text-muted-foreground">
          {t('investment.worldCanvas.loadingComparison', 'Comparing aligned metrics…')}
        </p>
      ) : !result ? (
        <div role="alert" className="flex flex-wrap items-center gap-2">
          {t('investment.worldCanvas.comparisonFailed', 'Could not compare these entities.')}
          <Button variant="outline" size="xs" onClick={refresh}>
            {t('investment.lens.retry', 'Retry')}
          </Button>
        </div>
      ) : start > 0 && !result.rows.length ? (
        <Button variant="outline" size="xs" onClick={() => setStart(0)}>
          {t('investment.lens.previous', 'Previous')}
        </Button>
      ) : !result.total ? (
        <p className="text-muted-foreground">
          {t(
            'investment.lens.noFigures',
            'No matching figures or saved snapshots. Check the names in World or import a World file.'
          )}
        </p>
      ) : (
        <>
          {!readOnly &&
            result.rows.some((row) =>
              row.cells.some((cell) => !cell.imported && cell.values?.length)
            ) && (
              <div className="flex flex-wrap items-center gap-2">
                <span>{t('investment.lens.alertWhen', 'Alert on')}</span>
                <Select value={op} onValueChange={setOp}>
                  <SelectTrigger
                    size="xs"
                    aria-label={t('investment.lens.condition', 'Check condition')}
                  >
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="contested">
                      {t('investment.lens.conflictingFigures', 'Conflicting figures')}
                    </SelectItem>
                    {['<', '<=', '=', '!=', '>=', '>'].map((value) => (
                      <SelectItem key={value} value={value}>
                        {value}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
                {op !== 'contested' && (
                  <>
                    <Input
                      density="compact"
                      className="w-28"
                      aria-label={t('investment.lens.limit', 'Threshold')}
                      value={threshold}
                      maxLength={130}
                      aria-invalid={!!threshold && !predicate.success}
                      onChange={(event) => setThreshold(event.target.value)}
                    />
                    <span className="text-muted-foreground">
                      {t('investment.lens.alertAlso', 'Also alerts on conflicts.')}
                    </span>
                  </>
                )}
              </div>
            )}
          {failure && (
            <p role="alert" className="text-destructive">
              {t(
                'investment.lens.checkFailed',
                'Could not update the check. Refresh and try again.'
              )}
            </p>
          )}
          <div className="scrollbar-sleek max-h-[60vh] overflow-auto rounded-md border border-border">
            <table className="w-full text-left text-xs">
              <thead className="sticky top-0 z-10 bg-muted text-muted-foreground">
                <tr>
                  <th className="sticky left-0 min-w-36 bg-muted px-3 py-2 font-medium">
                    {t('investment.worldCanvas.metricCol', 'Metric')}
                  </th>
                  {peers.map((peer) => (
                    <th
                      key={JSON.stringify(peer)}
                      className="min-w-40 px-3 py-2 font-medium wrap-anywhere"
                    >
                      <bdi>{peer.name}</bdi>
                    </th>
                  ))}
                </tr>
              </thead>
              {[false, true].map((nonGaap) => {
                const rows = result.rows.filter((row) => adjusted(row.dimension) === nonGaap)
                if (!rows.length) {
                  return null
                }
                return (
                  <tbody key={String(nonGaap)} className="divide-y divide-border">
                    <tr>
                      <th
                        scope="rowgroup"
                        colSpan={peers.length + 1}
                        className="bg-muted/50 px-3 py-1.5 text-2xs font-medium"
                      >
                        <span className="sticky left-3">
                          {nonGaap
                            ? t('investment.lens.adjusted', 'Non-GAAP / Adjusted')
                            : t('investment.lens.reported', 'Reported figures')}
                        </span>
                      </th>
                    </tr>
                    {rows.map(({ dimension, cells, mixedPeriods }) => (
                      <tr key={JSON.stringify(dimension)}>
                        <th
                          scope="row"
                          className="sticky left-0 max-w-48 space-y-1 bg-background px-3 py-2 font-medium wrap-anywhere"
                        >
                          <bdi>{metricName(dimension.metric, locale)}</bdi>
                          <div className="text-2xs font-normal text-muted-foreground">
                            {describeDimension(dimension, t)}
                          </div>
                          {mixedPeriods && (
                            <Badge variant="warning">
                              {t('investment.lens.mixed', 'Mixed periods')}
                            </Badge>
                          )}
                        </th>
                        {cells.map((cell) => (
                          <td
                            key={JSON.stringify(cell.entity)}
                            className="max-w-56 space-y-1 px-3 py-2 align-top wrap-anywhere"
                          >
                            <Reading
                              unavailable={!!binding && binding.status !== 'ok'}
                              cell={cell}
                              currency={dimension.currency}
                            />
                            {cell.imported && (
                              <p className="text-2xs text-muted-foreground">
                                {t('investment.lens.importAlertsOff', 'Alerts unavailable')}
                              </p>
                            )}
                            {!readOnly && !cell.imported && cell.values?.length && (
                              <Button
                                size="xs"
                                variant="ghost-muted-inset"
                                disabled={busy || !predicate.success}
                                onClick={() => void addCheck(cell.entity, dimension)}
                              >
                                <Plus />
                                {t('investment.lens.addCheck', 'Add check')}
                              </Button>
                            )}
                          </td>
                        ))}
                      </tr>
                    ))}
                  </tbody>
                )
              })}
            </table>
          </div>
          {(start > 0 || result.total > result.rows.length) && (
            <div className="flex items-center justify-end gap-2">
              <Button
                size="xs"
                variant="ghost-inset"
                disabled={!start}
                onClick={() => setStart(Math.max(0, start - 32))}
              >
                {t('investment.lens.previous', 'Previous')}
              </Button>
              <span className="tabular-nums">
                {start + 1}–{start + result.rows.length} / {result.total}
              </span>
              <Button
                size="xs"
                variant="ghost-inset"
                disabled={start + result.rows.length >= result.total}
                onClick={() => setStart(start + result.rows.length)}
              >
                {t('investment.lens.next', 'Next')}
              </Button>
            </div>
          )}
        </>
      )}
    </section>
  )
}
