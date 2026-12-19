import { useState, useEffect, useRef } from 'react'
import { BookMarked, ChevronRight, History, ListChecks, ListTree, Network } from 'lucide-react'
import { useTranslate, useIntlLocale } from '@/i18n/use-translate'
import { split } from '../../../../shared/loupist/lens-sections'
import { Button } from '../ui/button'
import { Tabs, TabsContent, TabsList, TabsTrigger } from '../ui/tabs'
import { Tooltip, TooltipContent, TooltipTrigger } from '../ui/tooltip'
import { groupCitedSources, type LensDetail, type LensRow, type LensCall } from './lens-api'
import { LensChecks } from './LensChecks'
import { LensLinkGraph } from './LensLinkGraph'
import { SourceLink } from './SourceLink'

export type LensInspectorTab = 'outline' | 'sources' | 'links' | 'checks' | 'history'

type Props = {
  botWorkspace?: string
  detail: LensDetail
  request: LensCall
  refresh: () => void
  readOnly: boolean
  onCompare: () => void
  backlinks: LensRow[]
  select: (id: string) => void
  citation?: { id: string }
  history: (revision?: number) => void
  onHeading: (index: number) => void
  body: string
  pages: LensRow[]
  tab: LensInspectorTab
  setTab: (tab: LensInspectorTab) => void
}

export function LensSources({
  botWorkspace,
  detail,
  request,
  refresh,
  readOnly,
  onCompare,
  backlinks,
  select,
  citation,
  history,
  body,
  pages,
  tab,
  setTab,
  onHeading
}: Props) {
  const locale = useIntlLocale()
  const t = useTranslate()
  const tabs = [
    ['outline', ListTree, t('investment.wiki.outline', 'Outline')],
    ['sources', BookMarked, t('investment.wiki.citations', 'Sources')],
    ['links', Network, t('investment.wiki.connections', 'Backlinks & local graph')],
    ['checks', ListChecks, t('investment.lens.checks', 'Checks')],
    ['history', History, t('investment.wiki.timeline', 'Evolution & history')]
  ] as const
  const occurrences = new Map<string, number>()
  const headings = split(body)
    .filter((section) => section.depth)
    .map((section) => {
      const label = `${section.depth}:${section.heading}`
      const count = (occurrences.get(label) ?? 0) + 1
      occurrences.set(label, count)
      return { ...section, key: `${label}:${count}` }
    })
  const base = Math.min(...headings.map((section) => section.depth))
  return (
    <Tabs
      value={tab}
      onValueChange={(value) => {
        const selected = tabs.find(([id]) => id === value)
        if (selected) {
          setTab(selected[0])
        }
      }}
      className="h-full min-h-0"
    >
      <div className="flex h-11 shrink-0 items-center justify-center border-b px-3">
        <TabsList
          variant="line"
          className="w-full justify-between"
          aria-label={t('investment.wiki.inspector', 'Page details')}
        >
          {tabs.map(([id, Icon, label]) => (
            <Tooltip key={id}>
              <TabsTrigger asChild value={id} aria-label={label}>
                <TooltipTrigger>
                  <Icon />
                  {id === 'checks' && detail.readings.some((r) => r.alert) && (
                    <span className="absolute right-1 top-1 size-1.5 rounded-full bg-status-warning-text" />
                  )}
                </TooltipTrigger>
              </TabsTrigger>
              <TooltipContent side="top" sideOffset={4}>
                {label}
              </TooltipContent>
            </Tooltip>
          ))}
        </TabsList>
      </div>
      {tabs.map(([id, , label]) => (
        <TabsContent key={id} value={id} className="min-h-0">
          <div className="scrollbar-sleek h-full space-y-3 overflow-y-auto px-4 pt-3 pb-5 text-xs wrap-anywhere">
            {id !== 'checks' && <h3 className="font-semibold">{label}</h3>}
            {id === 'outline' && (
              <nav className="-mx-1">
                {headings.map((section, index) => (
                  <div
                    key={section.key}
                    style={{ paddingInlineStart: (section.depth - base) * 12 }}
                  >
                    <Button
                      size="menu"
                      variant="ghost-inset"
                      className="h-auto w-full justify-start whitespace-normal text-left"
                      onClick={() => onHeading(index)}
                    >
                      <span className="border-l-2 pl-2 font-normal">
                        {section.text
                          .split(/\r?\n/, 1)[0]
                          .replace(/^\s*#+\s*|\s+#+$/g, '')
                          .replace(/\[\[(?:[^\]|]*\|)?([^\]]+)\]\]/g, '$1')}
                      </span>
                    </Button>
                  </div>
                ))}
                {!headings.length && (
                  <p className="px-1 text-muted-foreground">
                    {t('investment.wiki.noHeadings', 'Add headings to navigate this page.')}
                  </p>
                )}
              </nav>
            )}
            {id === 'sources' && <Citations {...{ body, detail, citation }} />}
            {id === 'links' && (
              <LensLinkGraph page={detail.page} {...{ body, pages, backlinks, select }} />
            )}
            {id === 'checks' && (
              <LensChecks {...{ botWorkspace, detail, request, refresh, readOnly, onCompare }} />
            )}
            {id === 'history' && (
              <>
                <Button size="xs" variant="outline" onClick={() => history()}>
                  <History />
                  {t('investment.wiki.history', 'History')}
                </Button>
                <ol className="space-y-3 border-l pl-2">
                  {detail.evolution.toReversed().map((e) => (
                    <li key={e.id}>
                      <button
                        type="button"
                        className="w-full space-y-1 rounded-md p-1 text-left hover:bg-accent"
                        onClick={() => history(e.revision)}
                      >
                        <span className="block text-2xs text-muted-foreground">
                          v{e.revision} · {new Date(e.recordedAt).toLocaleDateString(locale)} ·{' '}
                          {e.author === 'agent'
                            ? t('investment.wiki.agent', 'Agent')
                            : e.author === 'user'
                              ? t('investment.wiki.you', 'You')
                              : t('investment.wiki.import', 'Imported')}
                        </span>
                        {e.summary && <bdi className="block">{e.summary}</bdi>}
                      </button>
                    </li>
                  ))}
                </ol>
              </>
            )}
          </div>
        </TabsContent>
      ))}
    </Tabs>
  )
}

function Citations({ body, detail, citation }: Pick<Props, 'body' | 'detail' | 'citation'>) {
  const locale = useIntlLocale()
  const t = useTranslate()
  const { groups, byId } = groupCitedSources(body, detail.citations)
  const activeKey = citation ? byId.get(citation.id)?.key : undefined
  const [expanded, setExpanded] = useState<string | undefined>(activeKey ?? groups[0]?.key)
  const active = useRef<HTMLButtonElement>(null)
  useEffect(() => {
    if (activeKey) {
      setExpanded(activeKey)
      active.current?.scrollIntoView({ block: 'nearest' })
    }
  }, [activeKey, citation])
  return (
    <div className="divide-y">
      {groups.map((group) => {
        const c = group.primary
        const isExpanded = expanded === group.key
        return (
          <section key={group.key} className="space-y-2 py-3 first:pt-0">
            <button
              type="button"
              ref={group.key === activeKey ? active : undefined}
              className="group flex w-full items-start gap-1 rounded-md p-1 text-left font-medium hover:bg-accent"
              aria-expanded={isExpanded}
              onClick={() => setExpanded(isExpanded ? undefined : group.key)}
            >
              <ChevronRight className="mt-0.5 size-3 shrink-0 text-muted-foreground group-aria-expanded:rotate-90" />
              <span>
                <bdi className="mr-1 text-muted-foreground">[{group.index}]</bdi>
                <bdi>{c.title}</bdi>
                {group.quotes.length > 1 && (
                  <bdi className="ml-1 text-2xs font-normal text-muted-foreground tabular-nums">
                    ({group.quotes.length})
                  </bdi>
                )}
              </span>
            </button>
            <div className="space-y-2 pl-5">
              {isExpanded &&
                group.quotes.map((entry) => {
                  const highlighted =
                    group.quotes.length > 1 && entry.ids.includes(citation?.id ?? '')
                  return (
                    <blockquote
                      key={entry.id}
                      dir="auto"
                      className={
                        highlighted
                          ? 'select-text whitespace-pre-wrap border-l-2 border-primary pl-2 leading-5'
                          : 'select-text whitespace-pre-wrap border-l-2 pl-2 leading-5'
                      }
                    >
                      {entry.quote}
                    </blockquote>
                  )
                })}
              <p className="text-2xs text-muted-foreground">
                {c.publisher && (
                  <>
                    <bdi>{c.publisher}</bdi> ·{' '}
                  </>
                )}
                {c.publishedAt?.slice(0, 10) ?? new Date(c.capturedAt).toLocaleDateString(locale)}
              </p>
              {c.url && <SourceLink url={c.url} />}
            </div>
          </section>
        )
      })}
      {!groups.length && (
        <p className="text-muted-foreground">
          {t('investment.wiki.noCitations', 'No sources cited on this page.')}
        </p>
      )}
    </div>
  )
}
