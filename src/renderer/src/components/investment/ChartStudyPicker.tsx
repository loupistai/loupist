import { useRef, useState } from 'react'
import { BookmarkPlus, Code2, Import, X } from 'lucide-react'
import { useTranslate } from '@/i18n/use-translate'
import type { ChartCoverage, ChartState } from '../../../../shared/chart'
import type { IndicatorSpec, StudyInstance } from '../../../../shared/chart-compute'
import { studies, type Study } from '../../../../shared/rpc-contract/chart-params'
import { CommandDialog, CommandEmpty, CommandGroup, CommandInput, CommandList } from '../ui/command'
import { Button } from '../ui/button'
import type { ScriptRecord, ScriptVersion } from '../../../../shared/chart-script/contracts'
import type { ChartScriptTarget } from './chart-script-editor'
import { ChartScriptLibrary } from './ChartScriptLibrary'
import { ChartTemplateDialog, type TemplateEdit } from './ChartTemplateDialog'
import { CatalogItem, useStudySearch, TemplateItem, AttachedItem } from './ChartStudyCatalog'
import { StudyAction } from './ChartStudyActions'
import type { RunChart } from './chart-studies'
import {
  CHART_PRESETS_KEY,
  DEFAULT_CHART_PRESET_PREFS,
  useInvestmentViewPrefs
} from './investment-view-prefs'

type Tab =
  | IndicatorSpec['category']
  | 'scripts'
  | 'history'
  | 'all'
  | 'favorites'
  | 'attached'
  | 'templates'

function legacyPreset(value: unknown): Study[] | undefined {
  if (!Array.isArray(value) || !value.every((s): s is Study => studies.includes(s))) {
    return undefined
  }
  return [...new Set(value)]
}

export default function ChartStudyPicker({
  state,
  coverage,
  run,
  close,
  edit,
  editScript,
  initialTab
}: {
  state: ChartState
  coverage: ChartCoverage
  run: RunChart
  close: () => void
  edit: (study: StudyInstance) => void
  editScript: (target: ChartScriptTarget) => void
  initialTab: Tab
}) {
  const t = useTranslate()
  const [scripts, setScripts] = useState<Omit<ScriptRecord, 'source'>[]>([])
  const [history, setHistory] = useState<ScriptVersion[]>([])
  const [tab, setTab] = useState<Tab>(initialTab)
  const [query, setQuery] = useState('')
  const matches = useStudySearch(query)
  const input = useRef<HTMLInputElement>(null)
  const [template, setTemplate] = useState<TemplateEdit>()
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [prefs, savePrefs] = useInvestmentViewPrefs(CHART_PRESETS_KEY, DEFAULT_CHART_PRESET_PREFS)
  const favorites = Array.isArray(prefs.favorites) ? prefs.favorites : []
  const legacy = legacyPreset(prefs.savedStudies)
  const { studies: attached, templates = [], templateVersion, layoutRevision } = state
  if (template) {
    return (
      <ChartTemplateDialog
        edit={template}
        state={state}
        coverage={coverage}
        run={run}
        cancel={() => setTemplate(undefined)}
        complete={() => {
          if (template.legacyStudies) {
            savePrefs({ savedStudies: null })
          }
          if (template.action === 'template-apply') {
            close()
          } else {
            setTemplate(undefined)
          }
        }}
      />
    )
  }
  const isCatalog =
    tab !== 'scripts' && tab !== 'history' && tab !== 'attached' && tab !== 'templates'
  const starred = matches.filter((s) => favorites.includes(s.type))
  const categories = [
    ['trend', t('investment.study.trend', 'Trend')],
    ['momentum', t('investment.study.momentum', 'Momentum')],
    ['volume', t('investment.chart.colVolume', 'Volume')],
    ['volatility', t('investment.study.volatility', 'Volatility & strength')]
  ] as const
  const tabs: readonly (readonly [Tab, string, number?])[] = [
    ['all', t('investment.study.builtIn', 'Built-in'), matches.length],
    ...categories.map(
      ([value, label]) =>
        [value, label, matches.filter((s) => s.category === value).length] as const
    ),
    ['favorites', t('investment.study.favorites', 'Favorites'), starred.length],
    ['attached', t('investment.study.onChart', 'On chart'), attached.length],
    ['templates', t('investment.study.templates', 'Templates'), templates.length],
    [
      'scripts',
      t('investment.script.mine', 'My Scripts'),
      tab === 'scripts' ? scripts.length : undefined
    ],
    [
      'history',
      t('investment.script.history', 'Script history'),
      tab === 'history' ? history.length : undefined
    ]
  ]
  const title = t('investment.chart.indicators', 'Indicators')
  const search =
    tab === 'scripts' || tab === 'history'
      ? t('investment.script.search', 'Search scripts…')
      : tab === 'templates'
        ? t('investment.study.findTemplate', 'Search templates…')
        : t('investment.study.search', 'Search indicators…')
  const limit = attached.length >= 24
  function add(spec: IndicatorSpec) {
    if (busy) {
      return
    }
    setBusy(true)
    setError('')
    run(
      { action: 'study-add', type: spec.type, layoutRevision },
      () => {
        setBusy(false)
        input.current?.focus()
      },
      (message) => {
        setBusy(false)
        setError(message)
      }
    )
  }
  function catalogItem(spec: IndicatorSpec) {
    const { type } = spec
    const favorite = favorites.includes(type)
    return (
      <CatalogItem
        key={type}
        spec={spec}
        coverage={coverage}
        attached={attached}
        busy={busy}
        limit={limit}
        add={add}
        edit={edit}
        favorite={favorite}
        toggle={() => {
          savePrefs({
            favorites: favorite ? favorites.filter((s) => s !== type) : [...favorites, type]
          })
          input.current?.focus()
        }}
      />
    )
  }
  return (
    <CommandDialog
      open
      onOpenChange={(open) => !open && !busy && close()}
      title={title}
      description={search}
      shouldFilter={!isCatalog}
      contentClassName="top-[8%] w-4xl max-w-[95vw]"
      commandProps={{
        loop: true,
        className: 'max-h-[84dvh] [&_[cmdk-item]]:min-h-10 [&_[cmdk-item]]:py-1.5'
      }}
    >
      <CommandInput
        ref={input}
        value={query}
        onValueChange={setQuery}
        aria-label={search}
        placeholder={search}
        trailing={
          <StudyAction label={t('investment.close', 'Close')} disabled={busy} onClick={close}>
            <X />
          </StudyAction>
        }
      />
      <div className="flex h-[min(68dvh,40rem)] min-h-0 flex-col sm:flex-row">
        <div
          className="flex shrink-0 gap-1 overflow-auto border-b p-2 scrollbar-sleek sm:w-52 sm:flex-col sm:bg-muted/20 sm:border-r sm:border-b-0"
          onKeyDown={(e) => e.stopPropagation()}
        >
          {tabs.map(([value, label, count]) => (
            <Button
              type="button"
              key={value}
              size="sm"
              className="justify-start text-left sm:h-auto sm:min-h-9 sm:whitespace-normal sm:data-[section=true]:mt-3"
              variant={tab === value ? 'secondary' : 'ghost'}
              disabled={busy}
              data-section={value === 'favorites' || value === 'scripts'}
              aria-pressed={tab === value}
              onClick={() => {
                setError('')
                if (!isCatalog || ['attached', 'templates', 'scripts', 'history'].includes(value)) {
                  setQuery('')
                }
                setTab(value)
                if (value === 'scripts' || value === 'history') {
                  setBusy(true)
                  run(
                    value === 'history' ? { action: 'script-history' } : { action: 'script-list' },
                    ({ script }) => {
                      setScripts(script?.scripts ?? [])
                      setHistory(script?.history ?? [])
                      setBusy(false)
                      input.current?.focus()
                    },
                    (message) => {
                      setBusy(false)
                      setError(message)
                    }
                  )
                }
                input.current?.focus()
              }}
            >
              {label}
              {count !== undefined && (
                <span
                  className="ml-auto pl-1 text-xs text-muted-foreground tabular-nums"
                  aria-live={value === 'attached' ? 'polite' : undefined}
                >
                  {count}
                </span>
              )}
            </Button>
          ))}
        </div>
        <CommandList
          key={tab}
          className="min-w-0 flex-1 max-h-full p-2 scrollbar-sleek-persistent"
          label={title}
        >
          <CommandEmpty>
            {tab === 'history' && !history.length && !busy
              ? t('investment.script.noHistory', 'Replaced and deleted scripts will appear here.')
              : (tab === 'scripts' && !scripts.length) || (tab === 'history' && busy)
                ? busy
                  ? t('investment.script.loading', 'Loading scripts…')
                  : t(
                      'investment.script.empty',
                      'Write a Chart Script to create a custom indicator.'
                    )
                : tab === 'favorites' && favorites.length === 0
                  ? t(
                      'investment.study.noFavorites',
                      'Star an indicator in Built-in to see it here.'
                    )
                  : tab === 'attached' && !attached.length
                    ? t('investment.study.noIndicators', 'No indicators')
                    : tab === 'templates' && !templates.length
                      ? t(
                          'investment.study.noTemplates',
                          'Save the indicators on this chart as a template.'
                        )
                      : t('investment.study.noResults', 'No matches')}
          </CommandEmpty>
          {tab === 'history' || tab === 'scripts' ? (
            <ChartScriptLibrary
              history={tab === 'history' ? history : undefined}
              items={scripts}
              busy={busy}
              setBusy={setBusy}
              run={run}
              edit={editScript}
              close={close}
              limit={limit}
              layoutRevision={layoutRevision}
              fail={setError}
              remove={(slug) => setScripts((items) => items.filter((item) => item.slug !== slug))}
            />
          ) : tab === 'templates' ? (
            templates.map((item) => (
              <TemplateItem
                key={item.name}
                item={item}
                layoutRevision={layoutRevision}
                templateVersion={templateVersion}
                setTemplate={setTemplate}
              />
            ))
          ) : tab === 'attached' ? (
            attached.map((study) => (
              <AttachedItem
                key={study.id}
                study={study}
                coverage={coverage}
                tf={state.tf}
                edit={edit}
              />
            ))
          ) : tab === 'favorites' ? (
            starred.map(catalogItem)
          ) : tab !== 'all' || query.trim() ? (
            matches.filter((s) => tab === 'all' || s.category === tab).map(catalogItem)
          ) : (
            categories.map(([category, heading]) => (
              <CommandGroup key={category} heading={heading}>
                {matches.filter((s) => s.category === category).map(catalogItem)}
              </CommandGroup>
            ))
          )}
        </CommandList>
      </div>
      {tab === 'scripts' && (
        <div
          className="flex items-center justify-end border-t p-2"
          onKeyDown={(e) => e.stopPropagation()}
        >
          <Button size="toolbar" variant="outline" disabled={busy} onClick={() => editScript({})}>
            <Code2 />
            {t('investment.script.new', 'New Chart Script')}
          </Button>
        </div>
      )}
      {tab === 'templates' && (
        <div
          className="flex flex-wrap items-center justify-end gap-2 border-t p-2"
          onKeyDown={(e) => e.stopPropagation()}
        >
          {legacy && (
            <Button
              size="toolbar"
              variant="ghost"
              onClick={() =>
                setTemplate({ action: 'template-save', legacyStudies: legacy, layoutRevision })
              }
            >
              <Import />
              {t('investment.study.importPreset', 'Import saved preset')}
            </Button>
          )}
          <Button
            size="toolbar"
            variant="outline"
            onClick={() => setTemplate({ action: 'template-save', layoutRevision })}
          >
            <BookmarkPlus />
            {t('investment.study.saveTemplate', 'Save template')}
          </Button>
        </div>
      )}
      {(error || (limit && (isCatalog || tab === 'scripts'))) && (
        <p role="alert" className="border-t px-3 py-2 text-xs text-destructive">
          {error ||
            t(
              'investment.study.limit',
              'Remove an indicator before adding another. This chart has 24 indicators.'
            )}
        </p>
      )}
    </CommandDialog>
  )
}
