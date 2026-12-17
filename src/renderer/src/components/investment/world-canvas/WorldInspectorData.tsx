import { useState } from 'react'
import {
  AlertTriangle,
  ArrowLeft,
  ArrowRight,
  ArrowRightLeft,
  ChartNoAxesColumn,
  ChevronRight,
  Waypoints
} from 'lucide-react'
import { useIntlLocale, useTranslate } from '@/i18n/use-translate'
import { adjusted } from '../../../../../shared/loupist/lens'
import type { WorldHit, WorldPage } from '../../../../../shared/loupist/world-query'
import { Button } from '../../ui/button'
import { metricName } from '../LensPeerFigures'
import { formatObservationAmount, formatObservationPeriod } from './world-authority'
import type { WorldSelection } from './world-explorer-state'
import { groupEvidence } from './world-inspector-evidence'
import type { WorldInspectorModel } from './world-inspector-model'
import type { LensComparisonSeed } from './WorldInspectorPanel'

export type WorldInspectorDataProps = {
  page: WorldPage
  labels: ReadonlyMap<string, string>
  viewModel: WorldInspectorModel
  onSelect: (selection: WorldSelection) => void
  onCompareInLens: (seed: LensComparisonSeed) => void
}

export function WorldInspectorData({
  page,
  labels,
  viewModel,
  onSelect,
  onCompareInLens
}: WorldInspectorDataProps) {
  const t = useTranslate()
  const [expanded, setExpanded] = useState(false)
  const edge = page.edges.find((candidate) => candidate.id === viewModel.id)
  const relations = edge
    ? [edge]
    : page.edges.filter((e) => e.from === viewModel.id || e.to === viewModel.id)
  const visible = expanded ? relations : relations.slice(0, 5)
  const subject = edge?.from ?? viewModel.id
  const figures = edge
    ? page.hits.filter((hit) => hit.fromId === edge.from || hit.fromId === edge.to)
    : [...viewModel.evidenceHits, ...viewModel.contestedGroups.flatMap((group) => group.witnesses)]
  const observations = figures.filter((hit) => hit.observation)
  const canCompare = viewModel.kind === 'entity' || viewModel.kind === 'relation'

  const entityButton = (id: string) => (
    <Button
      variant="ghost-inset"
      size="xs-compact"
      className="h-auto min-w-0 shrink justify-start text-left whitespace-normal"
      onClick={() => onSelect({ kind: 'node', id })}
    >
      <bdi className="wrap-anywhere">{labels.get(id)}</bdi>
    </Button>
  )
  return (
    <>
      {relations.length > 0 && (
        <section className="space-y-1 border-t pt-3">
          <h4 className="flex items-center gap-2 font-semibold">
            <Waypoints className="size-3.5 text-muted-foreground" />
            {t('investment.worldCanvas.relationsHeading', 'Relations ({{count}})', {
              count: relations.length
            })}
          </h4>
          {visible.map((relation) => {
            const outgoing = relation.from === viewModel.id
            const Arrow = outgoing ? ArrowRight : ArrowLeft
            return (
              <div key={relation.id} className="-mx-1.5 flex items-center gap-1">
                {edge ? (
                  <>
                    {entityButton(edge.from)}
                    <ArrowRight className="size-3.5 shrink-0 text-muted-foreground" />
                    {entityButton(edge.to)}
                  </>
                ) : (
                  <>
                    <Button
                      size="xs-compact"
                      variant="ghost-muted-inset"
                      className="h-auto w-1/2 justify-start text-left whitespace-normal"
                      onClick={() => onSelect({ kind: 'edge', id: relation.id })}
                    >
                      <span className="inline-flex min-w-0 items-center gap-1.5 font-normal">
                        <Arrow className="size-3.5" />
                        <bdi className="wrap-anywhere">{relation.label.replaceAll('_', ' ')}</bdi>
                      </span>
                    </Button>
                    {entityButton(outgoing ? relation.to : relation.from)}
                  </>
                )}
                {relation.contestedCount > 0 && (
                  <AlertTriangle
                    aria-label={t('investment.worldCanvas.contestedLabel', 'Contested')}
                    className="ml-auto size-3 shrink-0 text-status-warning-text"
                  />
                )}
              </div>
            )
          })}
          {visible.length < relations.length && (
            <Button variant="link-muted" size="inlineText" onClick={() => setExpanded(true)}>
              {t('investment.worldCanvas.showRemaining', 'Show remaining ({{count}})', {
                count: relations.length - visible.length
              })}
            </Button>
          )}
        </section>
      )}
      {(canCompare || observations.length > 0) && (
        <section className="space-y-2 border-t pt-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h4 className="flex items-center gap-2 font-semibold">
              <ChartNoAxesColumn className="size-3.5 text-muted-foreground" />
              {t('investment.worldCanvas.figures', 'Figures')}
            </h4>
            {canCompare && (
              <Button
                variant="outline"
                size="xs"
                onClick={() =>
                  onCompareInLens({
                    subjectId: subject,
                    subjectLabel: labels.get(subject) ?? viewModel.title,
                    peers: edge
                      ? [{ id: edge.to, label: labels.get(edge.to) ?? edge.to }]
                      : viewModel.peers
                  })
                }
              >
                <ArrowRightLeft className="size-3.5" />
                {t('investment.worldCanvas.compareInLens', 'Compare in Lens')}
              </Button>
            )}
          </div>
          {observations.length > 0 && (
            <FigureTable
              observations={observations}
              labels={labels}
              showEntity={viewModel.kind !== 'entity'}
            />
          )}
        </section>
      )}
    </>
  )
}

function FigureTable({
  observations,
  labels,
  showEntity
}: {
  observations: WorldHit[]
  labels: ReadonlyMap<string, string>
  showEntity: boolean
}) {
  const t = useTranslate()
  const series = groupEvidence(observations)
  return (
    <div className="scrollbar-sleek max-h-52 overflow-auto rounded-md border">
      <table className="w-full table-fixed text-left text-2xs select-text">
        <thead className="sticky top-0 bg-muted text-muted-foreground">
          <tr>
            <th className="w-[35%] px-2 py-1.5 font-medium">
              {t('investment.worldCanvas.metricCol', 'Metric')}
            </th>
            <th className="w-20 py-1.5 font-medium">
              {t('investment.worldCanvas.period', 'Period')}
            </th>
            <th className="px-2 py-1.5 text-right font-medium">
              {t('investment.worldCanvas.value', 'Value')}
            </th>
          </tr>
        </thead>
        {series.map(({ key, witnesses }) => (
          <FigureSeries key={key} witnesses={witnesses} labels={labels} showEntity={showEntity} />
        ))}
      </table>
    </div>
  )
}

function FigureSeries({
  witnesses,
  labels,
  showEntity
}: {
  witnesses: WorldHit[]
  labels: ReadonlyMap<string, string>
  showEntity: boolean
}) {
  const t = useTranslate()
  const locale = useIntlLocale()
  const [expanded, setExpanded] = useState(false)
  const summary = witnesses.filter((hit, index) => index === 0 || hit.contested)
  const hiddenCount = witnesses.length - summary.length
  const visible = expanded ? witnesses : summary
  return (
    <tbody className="divide-y border-t bg-background tabular-nums">
      {visible.map((hit, index) => {
        const obs = hit.observation
        if (!obs) {
          return null
        }
        const m = obs.measurement
        const period = formatObservationPeriod(m.startUs, m.endUs)
        return (
          <tr key={hit.revisionId} className="wrap-anywhere">
            <th scope="row" className="px-2 py-2 font-medium">
              {showEntity && (
                <bdi className="block text-muted-foreground">
                  {labels.get(hit.fromId) ?? hit.from}
                </bdi>
              )}
              <bdi>{metricName(m.metric, locale)}</bdi>
              {adjusted(m) && (
                <span className="block text-muted-foreground">
                  {t('investment.worldCanvas.nonGaapBadge', 'Non-GAAP')}
                </span>
              )}
              {index === 0 && hiddenCount > 0 && (
                <Button
                  variant="ghost-muted-inset"
                  size="xs-tight"
                  aria-expanded={expanded}
                  className="-ml-1 mt-0.5 flex h-auto max-w-full whitespace-normal text-left"
                  onClick={() => setExpanded((prev) => !prev)}
                >
                  <ChevronRight className={expanded ? 'size-3 rotate-90' : 'size-3'} />
                  {t('investment.worldCanvas.observationHistory', 'History ({{count}})', {
                    count: hiddenCount
                  })}
                </Button>
              )}
            </th>
            <td className="py-2 text-muted-foreground">{period.replace(' ~ ', ' – ')}</td>
            <td className="px-2 py-2 text-right text-xs font-medium">
              <bdi>{formatObservationAmount(obs)}</bdi>
              {hit.contested && (
                <span className="block text-2xs text-status-warning-text">
                  {t('investment.worldCanvas.contestedLabel', 'Contested')}
                </span>
              )}
            </td>
          </tr>
        )
      })}
    </tbody>
  )
}
