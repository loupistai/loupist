import { lazyWithRetry } from '@/app-shell/startup/lazy-with-retry'
import { InvestmentVisibility } from './investment-visibility'
import { memo, useLayoutEffect, useRef } from 'react'
import { useTranslate } from '@/i18n/use-translate'

import { linkedChartView } from './linked-chart'
import {
  useInvestment,
  useInvestmentContext,
  useReferencedProject,
  type Context
} from './investment-context'
import { workspaceKey, type InvestmentView } from './investment-state'
import { viewLabels } from './investment-labels'
import {
  isEmptyChartObjectId,
  isPortfolioDestination,
  parseInvestmentEntityId,
  type WorkspaceObjectRef
} from './workspace-object-ref'

const Watchlist = lazyWithRetry(async () => ({ default: (await import('./Watchlist')).Watchlist }))
const PortfolioSurface = lazyWithRetry(async () => ({
  default: (await import('./PortfolioSurface')).PortfolioSurface
}))
const ChartSurface = lazyWithRetry(async () => ({
  default: (await import('./ChartSurface')).ChartSurface
}))
const KnowledgeHub = lazyWithRetry(async () => ({
  default: (await import('./KnowledgeHub')).KnowledgeHub
}))

function InvestmentPane({
  visible = true,
  tabId,
  workspaceId,
  entityId,
  isFocused
}: {
  tabId: string
  visible?: boolean
  workspaceId: string
  entityId: string
  isFocused: boolean
}) {
  const t = useTranslate()
  const scope = useInvestmentContext(true, workspaceId)
  const parsed = parseInvestmentEntityId(entityId)
  const matchesScope =
    !!scope &&
    scope.workspace === workspaceId &&
    !!parsed &&
    parsed.host === scope.host &&
    parsed.ownerKind === scope.kind &&
    parsed.owner === scope.owner &&
    (parsed.instance ?? undefined) === (scope.instance ?? undefined)
  const linked = parsed?.ref.kind === 'chart' && parsed.ref.viewId?.startsWith('source:')
  const source =
    linked && scope && linkedChartView(scope) === parsed?.ref.viewId
      ? scope.agent?.investmentSource
      : null
  const project = useReferencedProject(source?.workspace ?? '')
  const dataScope = linked ? project : scope
  if (!dataScope || !matchesScope || !parsed) {
    return (
      <p className="p-5 text-sm text-muted-foreground">
        {t('investment.unavailable', 'This view is unavailable in the current workspace.')}
      </p>
    )
  }
  return (
    <InvestmentVisibility.Provider value={visible}>
      <Surface
        key={JSON.stringify([
          workspaceKey(dataScope),
          isPortfolioDestination(parsed.ref) ? tabId : entityId
        ])}
        tabId={tabId}
        scope={dataScope}
        objectRef={parsed.ref}
        isFocused={isFocused}
      />
    </InvestmentVisibility.Provider>
  )
}

export default memo(InvestmentPane)

function Surface({
  tabId,
  scope,
  objectRef,
  isFocused
}: {
  tabId: string
  scope: Context
  objectRef: WorkspaceObjectRef
  isFocused: boolean
}) {
  const t = useTranslate()
  const model = useInvestment(scope, tabId)
  const section = useRef<HTMLElement>(null)

  const labels = viewLabels(t)
  const selection = objectRef.viewId === 'selection' ? objectRef.objectId : undefined
  const view: InvestmentView =
    objectRef.kind === 'watchlist'
      ? 'watch'
      : objectRef.kind === 'chart' || objectRef.kind === 'knowledge'
        ? 'world'
        : objectRef.kind
  const title =
    objectRef.kind === 'chart'
      ? isEmptyChartObjectId(objectRef.objectId) || objectRef.objectId.startsWith('watch:')
        ? t('investment.tree.charts', 'Charts')
        : t('investment.chart.paneTitle', '{{symbol}} · Chart', { symbol: objectRef.objectId })
      : objectRef.kind === 'knowledge'
        ? t('investment.knowledge', 'Knowledge')
        : labels[view]
  const workspaceName = scope.workspaceName === scope.title ? null : scope.workspaceName
  const hasOwnHeader =
    objectRef.kind === 'chart' ||
    objectRef.kind === 'watchlist' ||
    objectRef.kind === 'portfolio' ||
    objectRef.kind === 'knowledge' ||
    objectRef.kind === 'world' ||
    objectRef.kind === 'lens' ||
    objectRef.kind === 'setup'
  const headerSubtitle = [
    scope.host !== 'local' ? scope.hostName : null,
    scope.title,
    workspaceName
  ]
    .filter(Boolean)
    .join(' · ')
  useLayoutEffect(() => {
    if (isFocused && section.current && !section.current.contains(document.activeElement)) {
      const target =
        (objectRef.kind === 'chart'
          ? section.current.querySelector<HTMLElement>('[data-chart-surface]')
          : null) ?? section.current
      target.focus({ preventScroll: true })
    }
  }, [isFocused, objectRef.kind])
  return (
    <section
      tabIndex={-1}
      aria-label={title}
      ref={section}
      onKeyDown={(event) => {
        if (
          objectRef.kind === 'chart' &&
          event.target === event.currentTarget &&
          event.key === '/' &&
          !event.defaultPrevented &&
          !event.nativeEvent.isComposing &&
          !event.ctrlKey &&
          !event.metaKey &&
          !event.altKey
        ) {
          const button = event.currentTarget.querySelector<HTMLButtonElement>(
            'button[aria-keyshortcuts="/"]:enabled'
          )
          if (button) {
            event.preventDefault()
            event.stopPropagation()
            button.click()
          }
        }
      }}
      className="@container scrollbar-sleek min-h-0 flex-1 overflow-y-auto bg-background text-sm text-foreground outline-none"
    >
      <div
        className={
          objectRef.kind === 'chart'
            ? 'flex h-full min-h-[480px] flex-col'
            : objectRef.kind === 'knowledge' ||
                objectRef.kind === 'world' ||
                objectRef.kind === 'lens' ||
                objectRef.kind === 'setup'
              ? 'flex h-full min-h-0 w-full flex-col wrap-anywhere'
              : objectRef.kind === 'portfolio'
                ? 'mx-auto flex max-w-5xl flex-col gap-5 p-4 wrap-anywhere @md:p-6'
                : 'mx-auto flex max-w-4xl flex-col gap-5 p-4 wrap-anywhere @md:p-6'
        }
      >
        <header className={hasOwnHeader ? 'sr-only' : 'space-y-0.5'}>
          {headerSubtitle ? (
            <p className="text-xs text-muted-foreground">{headerSubtitle}</p>
          ) : null}
          <h1 className="text-lg font-semibold tracking-tight">{title}</h1>
        </header>
        {objectRef.kind === 'chart' ? (
          <ChartSurface
            key={JSON.stringify([objectRef, scope.chartDirectory])}
            model={model}
            symbol={objectRef.objectId}
            revision={objectRef.revision}
          />
        ) : objectRef.kind === 'knowledge' ? (
          <KnowledgeHub key="knowledge" model={model} initialTab="world" />
        ) : objectRef.kind === 'setup' ? (
          <KnowledgeHub model={model} initialTab="lens" initialPageId="rules" />
        ) : objectRef.kind === 'watchlist' ? (
          <Watchlist model={model} initialEntryId={selection} />
        ) : objectRef.kind === 'portfolio' ? (
          <PortfolioSurface model={model} initialBookId={selection} />
        ) : (
          <KnowledgeHub
            model={model}
            initialPageId={objectRef.kind === 'lens' ? selection : undefined}
            initialEntityId={objectRef.viewId === 'entity' ? objectRef.objectId : undefined}
            initialGraph={objectRef.viewId === 'entity'}
            initialTab={objectRef.kind === 'lens' ? objectRef.kind : 'world'}
          />
        )}
      </div>
    </section>
  )
}
