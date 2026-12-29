import { VirtualRows } from '../VirtualRows'
import { useState } from 'react'
import { AlertTriangle, ChevronRight } from 'lucide-react'
import { useTranslate } from '@/i18n/use-translate'
import type { WorldNode, WorldPage } from '../../../../../shared/loupist/world-query'
import { Badge } from '../../ui/badge'
import { Button } from '../../ui/button'
import {
  authorityBadgeVariant,
  classifyOriginTaint,
  formatAuthorityLabel,
  highestAuthorityRank
} from './world-authority'
import type { WorldSelection } from './world-explorer-state'

export function WorldListView({
  page,
  nextPage,
  displayLabels,
  selection,
  onSelect,
  onDrillDownCommunity
}: {
  page: WorldPage
  nextPage: React.ReactNode
  displayLabels: ReadonlyMap<string, string>
  selection: WorldSelection | null
  onSelect: (next: WorldSelection | null) => void
  onDrillDownCommunity: (node: Extract<WorldNode, { kind: 'supernode' }>) => void
}): React.JSX.Element {
  const t = useTranslate()
  const [expanded, setExpanded] = useState(false)
  const visibleEdges = expanded ? page.edges : page.edges.slice(0, 60)
  const remaining = page.edges.length - visibleEdges.length

  return (
    <div
      role="region"
      aria-label={t('investment.worldCanvas.listView', 'List view')}
      className="scrollbar-sleek h-full space-y-3 overflow-y-auto p-3"
    >
      <div
        className={
          page.nodes.length > 60 ? 'space-y-2' : 'grid min-w-0 grid-cols-1 gap-2 @md:grid-cols-2'
        }
      >
        <VirtualRows items={page.nodes} estimate={108}>
          {(node) => {
            const active = selection?.kind === 'node' && selection.id === node.id
            const rank = highestAuthorityRank(node.authorityRanks)
            const taint = classifyOriginTaint(node.originTaintJson)
            const label = displayLabels.get(node.id) ?? node.label
            return (
              <div
                key={node.id}
                data-world-list-node={node.id}
                className={
                  active
                    ? 'flex min-w-0 flex-col gap-2 rounded-md border border-ring bg-accent/50 p-3 text-xs'
                    : 'flex min-w-0 flex-col gap-2 rounded-md border border-border bg-background p-3 text-xs hover:bg-accent/40'
                }
              >
                <div className="flex items-start justify-between gap-2">
                  <button
                    type="button"
                    aria-pressed={active}
                    onClick={() => onSelect({ kind: 'node', id: node.id })}
                    className="min-w-0 flex-1 text-left outline-none"
                  >
                    <p className="truncate font-medium text-foreground">{label}</p>
                    {node.kind === 'supernode' ? (
                      <p className="mt-0.5 truncate text-2xs text-muted-foreground">
                        {node.topLabels.slice(1).join(' · ') ||
                          t('investment.worldCanvas.clusterCount', '{{count}} entities', {
                            count: node.memberCount
                          })}
                      </p>
                    ) : (
                      <p className="mt-0.5 text-2xs text-muted-foreground">
                        {t(
                          'investment.worldCanvas.entityMetaSummary',
                          'Connected entities {{degree}} · Facts {{evidence}}',
                          {
                            degree: node.degree,
                            evidence: node.evidenceCount
                          }
                        )}
                      </p>
                    )}
                  </button>
                  {node.kind === 'supernode' ? (
                    <Button
                      type="button"
                      size="xs"
                      variant="outline"
                      onClick={() => onDrillDownCommunity(node)}
                    >
                      <span>{t('investment.worldCanvas.exploreCluster', 'Explore')}</span>
                      <ChevronRight className="size-3" />
                    </Button>
                  ) : null}
                </div>
                <div className="flex flex-wrap items-center gap-1.5">
                  <Badge variant={authorityBadgeVariant(rank, node.allCited)}>
                    {formatAuthorityLabel(rank, t, node.allCited)}
                  </Badge>
                  {node.kind === 'supernode' ? (
                    <Badge variant="compactMuted">
                      {t('investment.worldCanvas.clusterCount', '{{count}} entities', {
                        count: node.memberCount
                      })}
                    </Badge>
                  ) : null}
                  {node.contestedCount > 0 ? (
                    <Badge variant="warning">
                      <AlertTriangle className="size-3" />
                      {t('investment.worldCanvas.contestedCount', 'Contested {{count}}', {
                        count: node.contestedCount
                      })}
                    </Badge>
                  ) : null}
                  {taint.hasCustomConnector ? (
                    <Badge variant="compactOutline">
                      {t('investment.worldCanvas.customConnectorNotice', 'Restricted sharing')}
                    </Badge>
                  ) : null}
                </div>
              </div>
            )
          }}
        </VirtualRows>
      </div>

      {page.edges.length > 0 ? (
        <div className="space-y-1.5 border-t border-border pt-3">
          <p className="text-2xs font-medium text-muted-foreground">
            {t('investment.worldCanvas.relationsHeading', 'Relations ({{count}})', {
              count: page.edges.length
            })}
          </p>
          <div className="divide-y divide-border rounded-md border border-border bg-background">
            <VirtualRows items={visibleEdges} estimate={40}>
              {(edge) => {
                const active = selection?.kind === 'edge' && selection.id === edge.id
                const fromLabel = displayLabels.get(edge.from) ?? edge.from
                const toLabel = displayLabels.get(edge.to) ?? edge.to
                const rank = highestAuthorityRank(edge.authorityRanks)
                return (
                  <button
                    key={edge.id}
                    type="button"
                    aria-pressed={active}
                    onClick={() => onSelect({ kind: 'edge', id: edge.id })}
                    className={
                      active
                        ? 'flex w-full flex-wrap items-center justify-between gap-2 bg-accent/50 px-3 py-2 text-left text-xs'
                        : 'flex w-full flex-wrap items-center justify-between gap-2 px-3 py-2 text-left text-xs hover:bg-accent/40'
                    }
                  >
                    <span className="min-w-0 truncate text-foreground">
                      {fromLabel}{' '}
                      <span className="text-muted-foreground">
                        · {edge.label.replaceAll('_', ' ')} ·
                      </span>{' '}
                      {toLabel}
                    </span>
                    <span className="flex shrink-0 items-center gap-1.5">
                      {edge.contestedCount > 0 ? (
                        <Badge variant="warning">
                          {t('investment.worldCanvas.contestedLabel', 'Contested')}
                        </Badge>
                      ) : null}
                      <Badge variant={authorityBadgeVariant(rank, edge.allCited)}>
                        {formatAuthorityLabel(rank, t, edge.allCited)}
                      </Badge>
                    </span>
                  </button>
                )
              }}
            </VirtualRows>
          </div>
          {remaining > 0 && (
            <Button type="button" size="xs" variant="outline" onClick={() => setExpanded(true)}>
              {t('investment.worldCanvas.showRemaining', 'Show remaining ({{count}})', {
                count: remaining
              })}
            </Button>
          )}
        </div>
      ) : null}
      {nextPage}
    </div>
  )
}
