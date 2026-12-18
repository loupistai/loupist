import { toast } from 'sonner'
import { AlertTriangle, ChevronRight, FileText, Trash2, Undo2, X } from 'lucide-react'
import { useIntlLocale, useTranslate } from '@/i18n/use-translate'
import { adjusted } from '../../../../../shared/loupist/lens'
import { useAppStore } from '@/store'
import { statRuntimePath } from '@/runtime/files/metadata/runtime-file-metadata-client'
import {
  relativePathInsideRoot,
  resolveRuntimePath
} from '../../../../../shared/file-access/cross-platform-path'
import { detectLanguage } from '../../../../../shared/editor-language/editor-language-detect'
import { resolveInvestmentContextSnapshot, type InvestmentModel } from '../investment-context'
import { workspaceKey } from '../investment-state'
import { SourceLink } from '../SourceLink'
import type { WorldHit } from '../../../../../shared/loupist/world-query'
import { Badge } from '../../ui/badge'
import { Button } from '../../ui/button'
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '../../ui/collapsible'
import { Tooltip, TooltipContent, TooltipTrigger } from '../../ui/tooltip'
import type { LastDeletedWorldFact } from './use-world-fact-actions'
import {
  authorityBadgeVariant,
  classifyOriginTaint,
  formatAuthorityLabel,
  formatObservationAmount,
  formatObservationPeriod
} from './world-authority'

export function WorldInspectorUndoBanner({
  item,
  restoring,
  onUndo,
  onDismiss
}: {
  item: LastDeletedWorldFact | null
  restoring: boolean
  onUndo: () => void
  onDismiss: () => void
}): React.JSX.Element | null {
  const t = useTranslate()
  if (!item?.restore) {
    return null
  }
  return (
    <div
      data-world-inspector-undo="true"
      className="flex items-center justify-between gap-2 rounded-md border border-border bg-muted/40 px-2.5 py-2 text-2xs"
    >
      <span className="min-w-0 truncate text-muted-foreground">{item.summary}</span>
      <div className="flex shrink-0 items-center gap-1">
        <Button type="button" size="xs" variant="outline" disabled={restoring} onClick={onUndo}>
          <Undo2 className="size-3" />
          {t('common.undo', 'Undo')}
        </Button>
        <Button
          type="button"
          size="icon-xs"
          variant="ghost"
          aria-label={t('investment.close', 'Close')}
          onClick={onDismiss}
        >
          <X className="size-3" />
        </Button>
      </div>
    </div>
  )
}

export type WorldEvidenceDisplay = { showDates: boolean; showRevisions: boolean }

type WitnessProps = {
  scope: InvestmentModel['scope']
  display: WorldEvidenceDisplay
  contested?: boolean
  onDelete?: (hit: WorldHit) => void
  deletingId: string | null
}

export function WorldInspectorWitness({
  hits,
  ...props
}: WitnessProps & { hits: WorldHit[] }): React.JSX.Element {
  const t = useTranslate()
  const first = hits[0]
  const series = first.observation && hits.length > 1
  return (
    <article
      className={
        props.contested
          ? 'space-y-1.5 rounded-md border border-status-warning-border bg-status-warning-background/40 p-2.5 text-xs'
          : 'space-y-1.5 rounded-md border border-border bg-background p-2.5 text-xs'
      }
    >
      <WitnessDetails {...props} hits={series ? [first] : hits} />
      {series && (
        <Collapsible>
          <CollapsibleTrigger asChild>
            <Button variant="ghost-muted-inset" size="xs" className="group w-full justify-start">
              <ChevronRight className="size-3.5 group-data-[state=open]:rotate-90" />
              {t('investment.worldCanvas.moreObservations', 'More observations ({{count}})', {
                count: hits.length - 1
              })}
            </Button>
          </CollapsibleTrigger>
          <CollapsibleContent>
            {hits.slice(1).map((hit) => (
              <div key={hit.revisionId} className="space-y-1.5 border-t py-2">
                <WitnessDetails {...props} hits={[hit]} />
              </div>
            ))}
          </CollapsibleContent>
        </Collapsible>
      )}
    </article>
  )
}

function WitnessDetails({
  scope,
  hits,
  contested,
  ...actions
}: WitnessProps & { hits: WorldHit[] }) {
  const t = useTranslate()
  const hit = hits[0]
  const taint = classifyOriginTaint(hit.originTaintJson)
  const obs = hit.observation
  const nonGaap = obs && adjusted(obs.measurement)
  const cell = hit.citation.cell
  const sharedClaim =
    hits.length > 1 &&
    hits.every((item) => item.from === hit.from && item.relation === hit.relation)
  const quote = (
    <blockquote
      dir="auto"
      className="border-l-2 border-callout-note/50 pl-2.5 leading-relaxed select-text whitespace-pre-wrap wrap-anywhere"
    >
      <mark className="bg-callout-note/10 text-foreground">{hit.excerpt}</mark>
    </blockquote>
  )

  return (
    <>
      <div className="flex min-w-0 items-center gap-1.5">
        <FileText className="size-3.5 shrink-0 text-muted-foreground" />
        <WitnessTitle hit={hit} scope={scope} />
      </div>
      {hit.url && (
        <SourceLink url={hit.url} className="min-w-0 shrink">
          <span className="text-theme-accent">{hit.url}</span>
        </SourceLink>
      )}
      <div className="flex flex-wrap items-center justify-between gap-1.5">
        <div className="flex flex-wrap items-center gap-1">
          <Badge variant={authorityBadgeVariant(hit.authorityRank)}>
            {formatAuthorityLabel(hit.authorityRank, t)}
          </Badge>
          {contested ? (
            <Badge variant="warning">
              <AlertTriangle className="size-3" />
              {t('investment.worldCanvas.contestedSide', 'Conflicting witness')}
            </Badge>
          ) : null}
          {taint.hasChatEvidence ? (
            <Badge variant="compactMuted">
              {t('investment.worldCanvas.chatAuthored', 'Saved in chat')}
            </Badge>
          ) : null}
          {taint.hasCustomConnector ? (
            <Badge variant="compactOutline">
              {t('investment.worldCanvas.customConnectorNotice', 'Restricted sharing')}
            </Badge>
          ) : null}
          {!taint.hasCustomConnector && taint.hasExternalText ? (
            <Badge variant="compactMuted">
              {t('investment.worldCanvas.externalTextNotice', 'External text')}
            </Badge>
          ) : null}
          {nonGaap ? (
            <Badge variant="compactMuted">
              {t('investment.worldCanvas.nonGaapBadge', 'Non-GAAP')}
            </Badge>
          ) : null}
          {hit.historical ? (
            <Badge variant="compactMuted">
              {t('investment.worldCanvas.historicalBadge', 'Prior period')}
            </Badge>
          ) : null}
        </div>
        {obs && <WitnessActions {...actions} hit={hit} />}
      </div>
      {obs ? (
        <div className="flex flex-wrap items-baseline justify-between gap-2">
          <span className="font-semibold text-foreground tabular-nums">
            {formatObservationAmount(obs)}
          </span>
          <span className="font-mono text-2xs text-muted-foreground">
            {formatObservationPeriod(obs.measurement.startUs, obs.measurement.endUs)}
          </span>
        </div>
      ) : (
        <>
          {sharedClaim && (
            <p className="font-medium select-text wrap-anywhere">
              <bdi>{hit.from}</bdi> · <bdi>{hit.relation.replaceAll('_', ' ')}</bdi>
            </p>
          )}
          <div className="divide-y">
            {hits.map((item) => (
              <div key={item.revisionId} className="flex items-center justify-between gap-1 py-0.5">
                <p className="min-w-0 font-medium text-foreground select-text wrap-anywhere">
                  {!sharedClaim && (
                    <>
                      <bdi>{item.from}</bdi> ·{' '}
                      <bdi className="text-muted-foreground">
                        {item.relation.replaceAll('_', ' ')}
                      </bdi>{' '}
                      ·{' '}
                    </>
                  )}
                  <bdi>{item.to}</bdi>
                </p>
                <WitnessActions {...actions} hit={item} />
              </div>
            ))}
          </div>
        </>
      )}
      {cell && hit.rawRow?.length ? (
        <details className="group/row">
          <summary className="flex cursor-pointer list-none items-center gap-1 text-2xs font-medium">
            <ChevronRight className="size-3.5 shrink-0 group-open/row:rotate-90" />
            <span className="shrink-0">
              {t('investment.worldCanvas.sourceRow', 'Source row {{row}}', { row: cell.row })}
            </span>
            <bdi className="font-mono text-muted-foreground wrap-anywhere">
              {cell.pointer || cell.label}
            </bdi>
          </summary>
          {quote}
          <div className="scrollbar-sleek mt-2 max-h-52 overflow-auto rounded-md border select-text">
            <table className="w-full table-fixed text-left font-mono text-2xs whitespace-pre-wrap wrap-anywhere">
              <tbody className="divide-y">
                {hit.rawRow.map(({ name, value }) => (
                  <tr key={name}>
                    <th scope="row" className="w-1/3 bg-muted px-2 py-1 font-medium">
                      <bdi>{name}</bdi>
                    </th>
                    <td className="px-2 py-1">
                      <bdi>{value}</bdi>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </details>
      ) : (
        <>
          {quote}
          {cell && (
            <p className="font-mono text-2xs text-muted-foreground select-text wrap-anywhere">
              #{cell.row} {cell.pointer || cell.label}
            </p>
          )}
        </>
      )}
      {!cell && actions.display.showRevisions && (
        <span className="font-mono text-2xs text-muted-foreground">
          {t('investment.worldCanvas.byteSpan', 'bytes {{start}}–{{end}}', {
            start: hit.citation.byteStart,
            end: hit.citation.byteEnd
          })}
        </span>
      )}
    </>
  )
}

function WitnessActions({
  hit,
  display,
  onDelete,
  deletingId
}: Omit<WitnessProps, 'scope' | 'contested'> & { hit: WorldHit }) {
  const t = useTranslate()
  const locale = useIntlLocale()
  const recordedDate = display.showDates && hit.recordedAt.slice(0, 10)
  const formattedDate = recordedDate
    ? new Date(`${recordedDate}T00:00:00Z`).toLocaleDateString(locale, {
        year: 'numeric',
        month: 'short',
        day: 'numeric',
        timeZone: 'UTC'
      })
    : ''

  const remove = t('investment.worldCanvas.deleteFact', 'Remove fact')
  return (
    <div
      data-world-witness={hit.revisionId}
      className="flex flex-wrap items-center justify-end gap-1 text-2xs text-muted-foreground"
    >
      {formattedDate && <span className="tabular-nums">{formattedDate}</span>}
      {display.showRevisions && (
        <span className="font-mono select-text" title={hit.citation.revisionId}>
          {hit.citation.revisionId.slice(0, 8)}
        </span>
      )}
      {onDelete && (
        <Tooltip>
          <TooltipTrigger asChild>
            <Button
              type="button"
              size="icon-xs"
              variant="ghost-muted-destructive"
              disabled={deletingId !== null}
              aria-label={remove}
              data-world-delete-witness={hit.revisionId}
              onClick={() => onDelete(hit)}
            >
              <Trash2 className="size-3" />
            </Button>
          </TooltipTrigger>
          <TooltipContent side="top" sideOffset={4}>
            {remove}
          </TooltipContent>
        </Tooltip>
      )}
    </div>
  )
}

function WitnessTitle({ hit, scope }: { hit: WorldHit; scope: InvestmentModel['scope'] }) {
  const t = useTranslate()
  const root = scope.host === 'local' ? scope.chartDirectory : undefined
  const title = <bdi className="min-w-0 font-medium select-text wrap-anywhere">{hit.title}</bdi>
  if (!root || hit.url || !/\.(csv|tsv|jsonl?|md|txt|pdf|xlsx?)$/i.test(hit.title)) {
    return title
  }
  const candidate = hit.title.replaceAll('\\', '/').replace(/^\.\//, '')
  if (
    candidate
      .split('/')
      .some(
        (part) =>
          !part || part.startsWith('.') || part.trim() !== part || /[:?#%\p{Cc}\p{Cf}]/u.test(part)
      )
  ) {
    return title
  }
  const filePath = resolveRuntimePath(root, candidate)
  const relativePath = relativePathInsideRoot(root, filePath)
  if (!relativePath || relativePath !== candidate) {
    return title
  }
  const unavailable = t(
    'investment.worldCanvas.fileUnavailable',
    'Could not open this workspace file.'
  )
  async function openFile() {
    const worktreeId = scope.workspace
    try {
      const stats = await statRuntimePath(
        { target: { kind: 'local' }, worktreeId, worktreePath: root },
        filePath
      )
      const state = useAppStore.getState()
      const current = resolveInvestmentContextSnapshot(state)
      if (
        !current ||
        workspaceKey(current) !== workspaceKey(scope) ||
        current.chartDirectory !== root
      ) {
        return
      }
      if (stats.isDirectory) {
        toast.error(unavailable)
        return
      }
      state.openFile(
        {
          worktreeId,
          filePath,
          relativePath: candidate,
          language: detectLanguage(filePath),
          mode: 'edit',
          runtimeEnvironmentId: null
        },
        { preview: true }
      )
    } catch {
      toast.error(unavailable)
    }
  }
  return (
    <Button
      size="inlineText"
      variant="link-underlined"
      className="min-w-0 shrink text-left whitespace-normal"
      onClick={() => void openFile()}
    >
      <span className="text-muted-foreground">
        {t('investment.worldCanvas.matchFile', 'Find workspace file')}
      </span>
      <span className="min-w-0 font-mono">{title}</span>
    </Button>
  )
}
