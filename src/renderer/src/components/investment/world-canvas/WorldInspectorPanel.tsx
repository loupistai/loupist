import { IdentityControls } from './IdentityControls'
import { useState } from 'react'
import {
  AlertTriangle,
  BookOpen,
  Focus,
  ChevronRight,
  LineChart,
  MessagesSquare,
  ShieldAlert,
  X
} from 'lucide-react'
import { useTranslate } from '@/i18n/use-translate'
import type { WorldHit } from '../../../../../shared/loupist/world-query'
import { Badge } from '../../ui/badge'
import { Button } from '../../ui/button'
import type { InvestmentModel } from '../investment-context'
import { useWorldFactActions, type LastDeletedWorldFact } from './use-world-fact-actions'
import { authorityBadgeVariant, formatAuthorityLabel } from './world-authority'
import { groupEvidence } from './world-inspector-evidence'
import type { WorldInspectorModel, WorldPeerCandidate } from './world-inspector-model'
import { WorldInspectorData, type WorldInspectorDataProps } from './WorldInspectorData'
import { WorldAskAgentBox } from './WorldAskAgentBox'
import {
  WorldInspectorUndoBanner,
  type WorldEvidenceDisplay,
  WorldInspectorWitness
} from './WorldInspectorWitness'

export type LensComparisonSeed = {
  subjectId: string
  subjectLabel: string
  peers: WorldPeerCandidate[]
}

type InspectorProps = WorldInspectorDataProps & {
  closeRef: React.Ref<HTMLButtonElement>
  model: InvestmentModel
  onFocusEntity: (id: string, label: string) => void
  display: WorldEvidenceDisplay
  detailLoading: boolean
  loadMoreDetails?: () => void
  onClearSelection: () => void
  onDrillDownCommunity: (communityId: string, label: string) => void
}

export function WorldInspectorPanel({
  viewModel,
  onRefresh,
  ...props
}: Omit<InspectorProps, 'viewModel'> & {
  viewModel: WorldInspectorModel | null
  onRefresh?: () => void
}): React.JSX.Element | null {
  const { model } = props
  const t = useTranslate()
  const factActions = useWorldFactActions({
    workspace: model.scope.workspace,
    host: model.scope.host,
    onRefresh: () => onRefresh?.(),
    t
  })

  if (!viewModel) {
    return factActions.lastDeleted ? (
      <div className="absolute inset-x-4 bottom-16 mx-auto max-w-sm rounded-md bg-card shadow-xs">
        <WorldInspectorUndoBanner
          item={factActions.lastDeleted}
          restoring={factActions.restoring}
          onUndo={() => void factActions.undoLastDelete()}
          onDismiss={factActions.dismissUndo}
        />
      </div>
    ) : null
  }

  return (
    <InspectorDetail
      key={viewModel.id}
      {...props}
      viewModel={viewModel}
      lastDeleted={factActions.lastDeleted}
      pendingId={factActions.pendingId}
      restoring={factActions.restoring}
      onPromote={
        model.scope.host === 'local' && model.scope.kind === 'project'
          ? factActions.promoteFact
          : undefined
      }
      onDeleteFact={
        model.scope.host === 'local' ? (hit) => void factActions.deleteFact(hit) : undefined
      }
      onUndoDelete={() => void factActions.undoLastDelete()}
      onIdentityChanged={onRefresh}
      onDismissUndo={factActions.dismissUndo}
    />
  )
}

function InspectorDetail({
  closeRef,
  model,
  page,
  labels,
  onSelect,
  onFocusEntity,
  viewModel,
  display,
  detailLoading,
  loadMoreDetails,
  lastDeleted,
  pendingId,
  restoring,
  onPromote,
  onDeleteFact,
  onUndoDelete,
  onIdentityChanged,
  onDismissUndo,
  onClearSelection,
  onDrillDownCommunity,
  onCompareInLens
}: InspectorProps & {
  lastDeleted: LastDeletedWorldFact | null
  pendingId: string | null
  restoring: boolean
  onPromote?: (hit: WorldHit, details: React.ReactNode) => void
  onDeleteFact?: (hit: WorldHit) => void
  onUndoDelete: () => void
  onIdentityChanged?: () => void
  onDismissUndo: () => void
}): React.JSX.Element {
  const t = useTranslate()
  const [askOpen, setAskOpen] = useState(false)
  const [expanded, setExpanded] = useState(false)
  const sources = groupEvidence(viewModel.evidenceHits)
  const visibleEvidence = expanded ? sources : sources.slice(0, 20)
  const remaining = sources.length - visibleEvidence.length
  const witnessProps = { scope: model.scope, display, onPromote, onDelete: onDeleteFact, pendingId }

  const communityId = viewModel.communityId
  const chartSymbol = viewModel.chartSymbol

  const kindLabel =
    viewModel.kind === 'supernode'
      ? t('investment.worldCanvas.kindCluster', 'Cluster')
      : viewModel.kind === 'meta'
        ? t('investment.worldCanvas.kindClusterLink', 'Cluster link')
        : viewModel.kind === 'relation'
          ? t('investment.worldCanvas.kindRelation', 'Connection')
          : t('investment.worldCanvas.kindEntity', 'Entity')

  return (
    <aside
      data-world-inspector={viewModel.id}
      aria-label={t('investment.worldCanvas.inspectorTitle', 'Citation & authority inspector')}
      className="scrollbar-sleek absolute inset-y-0 right-0 z-10 w-[min(100%,25rem)] shadow-floating @min-[50rem]/world:shadow-none shrink-0 space-y-3 overflow-y-auto border-l bg-card px-4 pb-4 text-xs text-card-foreground @min-[50rem]/world:static"
    >
      <WorldInspectorUndoBanner
        item={lastDeleted}
        restoring={restoring}
        onUndo={onUndoDelete}
        onDismiss={onDismissUndo}
      />
      <div className="space-y-1.5 pt-3">
        <div className="flex items-center justify-between gap-2">
          <span className="text-2xs font-semibold tracking-wider text-muted-foreground uppercase">
            {t('investment.worldCanvas.inspectorShortTitle', 'Inspector')} · {kindLabel}
          </span>
          <Button
            type="button"
            size="icon-xs"
            variant="ghost"
            ref={closeRef}
            aria-label={t('investment.close', 'Close')}
            onClick={onClearSelection}
          >
            <X className="size-3.5" />
          </Button>
        </div>
        <h3 dir="auto" className="text-lg font-semibold text-foreground select-text wrap-anywhere">
          {viewModel.kind === 'relation' ? viewModel.title.replaceAll('_', ' ') : viewModel.title}
        </h3>
        {viewModel.subtitle && (viewModel.kind === 'entity' || viewModel.kind === 'supernode') ? (
          <p className="text-muted-foreground wrap-anywhere">{viewModel.subtitle}</p>
        ) : null}

        <div className="flex flex-wrap items-center gap-1.5 pt-1">
          {viewModel.authorityRanks.map((rank) => (
            <Badge
              key={rank}
              variant={authorityBadgeVariant(rank, viewModel.allCited)}
              title={
                rank === viewModel.highestRank
                  ? t('investment.worldCanvas.authorityHeading', 'Highest source authority')
                  : undefined
              }
            >
              {formatAuthorityLabel(rank, t, viewModel.allCited)}
            </Badge>
          ))}
          {viewModel.contestedCount > 0 ? (
            <Badge variant="warning">
              <AlertTriangle className="size-3" />
              {t('investment.worldCanvas.contestedCount', 'Contested {{count}}', {
                count: viewModel.contestedCount
              })}
            </Badge>
          ) : null}
          {viewModel.taint.hasChatEvidence ? (
            <Badge variant="compactMuted">
              {t('investment.worldCanvas.chatAuthored', 'Saved in chat')}
            </Badge>
          ) : null}
          {viewModel.taint.hasCustomConnector ? (
            <Badge variant="compactOutline">
              <ShieldAlert className="size-3" />
              {t('investment.worldCanvas.customConnectorNotice', 'Restricted sharing')}
            </Badge>
          ) : null}
          {!viewModel.taint.hasCustomConnector && viewModel.taint.hasExternalText ? (
            <Badge variant="compactMuted">
              {t('investment.worldCanvas.externalTextNotice', 'External text')}
            </Badge>
          ) : null}
        </div>
      </div>

      {viewModel.kind === 'supernode' && communityId ? (
        <Button
          type="button"
          size="sm"
          variant="default"
          className="w-full justify-between"
          onClick={() => onDrillDownCommunity(communityId, viewModel.title)}
        >
          <span>{t('investment.worldCanvas.exploreClusterAction', 'Explore cluster members')}</span>
          <ChevronRight className="size-4" />
        </Button>
      ) : null}

      <div className="flex flex-wrap gap-1.5">
        <Button
          type="button"
          size="xs"
          variant={askOpen ? 'secondary' : 'outline'}
          onClick={() => setAskOpen((prev) => !prev)}
        >
          <MessagesSquare className="size-3.5" />
          {t('investment.worldCanvas.askAgent', 'Ask Agent')}
        </Button>
        {chartSymbol ? (
          <Button
            type="button"
            size="xs"
            variant="outline"
            onClick={() =>
              model.openObject(
                { kind: 'chart', objectId: chartSymbol, label: chartSymbol },
                'open-beside',
                { kind: 'user' }
              )
            }
          >
            <LineChart className="size-3.5" />
            {t('investment.tree.openChart', 'Open Chart')}
          </Button>
        ) : null}
        {viewModel.kind === 'entity' && (
          <Button
            type="button"
            size="xs"
            variant="outline"
            onClick={() => onFocusEntity(viewModel.id, viewModel.title)}
          >
            <Focus className="size-3.5" />
            {t('investment.worldCanvas.focus', 'Focus')}
          </Button>
        )}
      </div>

      {askOpen ? (
        <WorldAskAgentBox
          model={model}
          draftText={viewModel.askAgentDraft}
          onClose={() => setAskOpen(false)}
        />
      ) : null}

      {viewModel.kind === 'supernode' && viewModel.topLabels?.length ? (
        <div className="space-y-1.5">
          <p className="text-2xs font-medium text-muted-foreground">
            {t('investment.worldCanvas.topMembersHeading', 'Key entities in cluster')}
          </p>
          <div className="flex flex-wrap gap-1">
            {viewModel.topLabels.map((label) => (
              <Badge key={label} variant="compactOutline">
                {label}
              </Badge>
            ))}
          </div>
        </div>
      ) : null}

      <WorldInspectorData {...{ page, labels, viewModel, onSelect, onCompareInLens }} />
      {model.scope.host === 'local' && viewModel.kind === 'entity' && (
        <IdentityControls
          key={viewModel.title}
          workspace={model.scope.workspace}
          name={viewModel.title}
          changed={onIdentityChanged}
        />
      )}
      {viewModel.contestedGroups.length > 0 || viewModel.contestedStatements.length > 0 ? (
        <section
          data-world-contested-section="true"
          aria-label={t(
            'investment.worldCanvas.contestedHeading',
            'Conflicting witness comparison'
          )}
          className="space-y-2 border-t border-border pt-2.5"
        >
          <div className="flex items-center gap-1.5">
            <AlertTriangle className="size-3.5 text-status-warning-text" />
            <h4 className="font-semibold text-status-warning-text">
              {t('investment.worldCanvas.contestedHeading', 'Conflicting witness comparison')}
            </h4>
          </div>
          {viewModel.contestedGroups.map((group) => (
            <div key={group.key} className="space-y-1.5">
              <div className="flex flex-wrap items-center justify-between gap-1 text-2xs">
                <span className="font-medium text-foreground">{group.metricLabel}</span>
                <span className="font-mono text-muted-foreground">
                  {group.periodLabel} · {group.basisLabel}
                </span>
              </div>
              <div className="space-y-1.5">
                {group.witnesses.map((witness) => (
                  <WorldInspectorWitness
                    {...witnessProps}
                    key={witness.revisionId}
                    hits={[witness]}
                    contested
                  />
                ))}
              </div>
            </div>
          ))}
          {viewModel.contestedStatements.map((hit) => (
            <WorldInspectorWitness {...witnessProps} key={hit.revisionId} hits={[hit]} contested />
          ))}
        </section>
      ) : null}

      <section
        aria-label={t('investment.worldCanvas.sources', 'Sources')}
        className="space-y-2 border-t border-border pt-2.5"
      >
        <div className="flex items-center justify-between gap-2">
          <h4 className="flex items-center gap-2 font-semibold text-foreground">
            <BookOpen className="size-3.5 text-muted-foreground" />
            {t('investment.worldCanvas.sources', 'Sources')}
          </h4>
          {detailLoading ? (
            <span className="text-2xs text-muted-foreground">
              {t('investment.worldCanvas.loadingDetails', 'Loading citations…')}
            </span>
          ) : null}
        </div>
        {viewModel.evidenceHits.length === 0 && !detailLoading ? (
          <p className="text-muted-foreground">
            {viewModel.contestedGroups.length > 0 || viewModel.contestedStatements.length > 0
              ? t(
                  'investment.worldCanvas.onlyContestedFacts',
                  'All matching facts for this selection are shown in the conflict comparison above.'
                )
              : t(
                  'investment.worldCanvas.noCitationsLoaded',
                  'No public citations loaded for this item.'
                )}
          </p>
        ) : (
          <div className="space-y-1.5">
            {visibleEvidence.map(({ key, witnesses }) => (
              <WorldInspectorWitness {...witnessProps} key={key} hits={witnesses} />
            ))}
          </div>
        )}
        {remaining > 0 ? (
          <Button type="button" size="xs" variant="outline" onClick={() => setExpanded(true)}>
            {t('investment.worldCanvas.showRemaining', 'Show remaining ({{count}})', {
              count: remaining
            })}
          </Button>
        ) : (
          loadMoreDetails && (
            <Button type="button" size="xs" variant="outline" onClick={loadMoreDetails}>
              {t('investment.worldCanvas.loadMore', 'Load next page')}
            </Button>
          )
        )}
      </section>
    </aside>
  )
}
