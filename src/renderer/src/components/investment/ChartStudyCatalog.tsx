import { useEffect, useState } from 'react'
import { Layers, EyeOff, Trash2, Plus, SlidersHorizontal, Star } from 'lucide-react'
import { i18n, loadRendererUiLanguage } from '@/i18n/i18n'
import { useTranslate } from '@/i18n/use-translate'
import {
  catalog,
  instanceSpec,
  createStudy,
  type IndicatorSpec,
  type StudyInstance
} from '../../../../shared/chart-compute'
import type { ChartCoverage, ChartTemplate, ChartState } from '../../../../shared/chart'
import { CommandItem } from '../ui/command'
import type { TemplateEdit } from './ChartTemplateDialog'
import { AgentBadge, StudyAction } from './ChartStudyActions'
import {
  hasVisiblePlots,
  studyVisible,
  studyName,
  studyDisplayName,
  studySummary,
  studyUnavailable
} from './chart-studies'

const aliases: Partial<Record<IndicatorSpec['type'], string[]>> = {
  SMA: ['MA', '이평', '단순이평'],
  EMA: ['지수이평'],
  WMA: ['가중이평'],
  MA_RIBBON: ['이평', '이평선', '이평리본'],
  BB: ['볼린저', '볼밴'],
  ICHIMOKU: ['일목'],
  PSAR: ['파라볼릭'],
  ADX: ['방향성'],
  LSMA: ['Linear Regression'],
  FORCE_INDEX: ['EFI'],
  KLINGER: ['KVO'],
  CHAIKIN_OSC: ['CHO'],
  PVT: ['VPT'],
  VORTEX: ['VI'],
  VWMA: ['거래량가중이평']
}
function normalize(text: string) {
  return text
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[\s_./-]+/g, '')
}

export function useStudySearch(query: string) {
  const t = useTranslate()
  const korean = /[가-힣]/.test(query)
  const [ready, setReady] = useState(() => i18n.hasResourceBundle('ko', 'translation'))
  useEffect(() => {
    if (korean && !ready) {
      void loadRendererUiLanguage('ko').then(
        () => setReady(true),
        () => {}
      )
    }
  }, [korean, ready])
  const key = normalize(query)
  if (!key) {
    return catalog
  }
  return catalog
    .flatMap((spec) => {
      const words = [
        spec.type,
        ...(spec.aliases ?? []),
        ...(aliases[spec.type] ?? []),
        spec.name,
        studyName(t, spec)
      ]
      if (korean && ready) {
        words.push(
          i18n.t(`investment.study.names.${spec.type}`, { lng: 'ko', defaultValue: spec.name })
        )
      }
      const normalized = words.map(normalize)
      const rank = normalized.includes(key)
        ? 0
        : normalized.some((word) => word.startsWith(key))
          ? 1
          : normalized.some((word) => word.includes(key))
            ? 2
            : -1
      return rank < 0 ? [] : [{ spec, rank }]
    })
    .sort((a, b) => a.rank - b.rank)
    .map((item) => item.spec)
}

export function CatalogItem({
  spec,
  coverage,
  attached,
  add,
  edit,
  busy,
  limit,
  favorite,
  toggle
}: {
  spec: IndicatorSpec
  coverage: ChartCoverage
  attached: StudyInstance[]
  add: (spec: IndicatorSpec) => void
  edit: (study: StudyInstance) => void
  busy: boolean
  limit: boolean
  favorite: boolean
  toggle: () => void
}) {
  const t = useTranslate()
  const { type } = spec
  const name = studyName(t, spec)
  const unavailable = studyUnavailable(t, createStudy(type, 'preview', 'user'), coverage)
  const instances = attached.filter((s) => s.origin.type === type)
  const latest = instances.at(-1)
  return (
    <div className="flex items-center gap-1">
      <StudyAction
        label={
          favorite
            ? t('investment.study.unstar', 'Remove {{name}} from favorites', { name })
            : t('investment.study.star', 'Add {{name}} to favorites', { name })
        }
        pressed={favorite}
        disabled={busy}
        onClick={toggle}
      >
        <Star className={favorite ? 'size-3.5 fill-current text-foreground' : 'size-3.5'} />
      </StudyAction>
      <CommandItem
        className="min-w-0 flex-1 cursor-pointer"
        value={type}
        selection="palette"
        disabled={!!unavailable || busy || limit}
        onSelect={() => add(spec)}
      >
        <span className="min-w-0 flex-1 truncate">{name}</span>
        <span className="font-mono text-2xs text-muted-foreground">
          {type.replaceAll('_', ' ')}
        </span>
        <span className="hidden max-w-48 truncate text-right text-xs text-muted-foreground md:block md:min-w-20">
          {unavailable ??
            (spec.overlay
              ? t('investment.study.overlay', 'Overlay')
              : t('investment.study.newPane', 'New pane'))}
        </span>
        {unavailable && <span className="truncate text-xs md:hidden">{unavailable}</span>}
        {!unavailable && !limit && <Plus className="size-3.5" />}
      </CommandItem>
      <div className="flex w-12 shrink-0 items-center justify-end gap-1 text-xs tabular-nums">
        {latest && (
          <>
            <span aria-label={t('investment.study.onChart', 'On chart')}>{instances.length}</span>
            <StudyAction
              disabled={busy}
              label={t('investment.study.settings', '{{name}} settings', {
                name: studyDisplayName(latest, t)
              })}
              onClick={() => edit(latest)}
            >
              <SlidersHorizontal className="size-3.5" />
            </StudyAction>
          </>
        )}
      </div>
    </div>
  )
}
export function AttachedItem({
  study,
  tf,
  coverage,
  edit
}: {
  study: StudyInstance
  tf: ChartState['tf']
  coverage: ChartCoverage
  edit: (study: StudyInstance) => void
}) {
  const t = useTranslate()
  const name = studyName(t, instanceSpec(study))
  const unavailable = studyUnavailable(t, study, coverage)
  return (
    <CommandItem
      key={study.id}
      value={study.id}
      keywords={[name, studyDisplayName(study, t), study.origin.type]}
      selection="palette"
      onSelect={() => edit(study)}
    >
      {(!studyVisible(study, tf) || !hasVisiblePlots(study)) && <EyeOff className="size-3.5" />}
      <span className="min-w-0 flex-1 truncate">{studyDisplayName(study, t)}</span>
      {study.author === 'agent' && <AgentBadge />}
      <span className="max-w-64 truncate text-xs text-muted-foreground">{unavailable ?? name}</span>
      <SlidersHorizontal className="size-3.5" />
    </CommandItem>
  )
}
export function TemplateItem({
  item,
  layoutRevision,
  templateVersion,
  setTemplate
}: {
  item: ChartTemplate
  layoutRevision: number
  templateVersion: ChartState['templateVersion']
  setTemplate: (item: TemplateEdit) => void
}) {
  const t = useTranslate()
  return (
    <CommandItem
      key={item.name}
      value={item.name}
      selection="palette"
      keywords={item.studies.map(studySummary)}
      onSelect={() =>
        setTemplate({ action: 'template-apply', item, layoutRevision, templateVersion })
      }
    >
      <Layers className="size-4" />
      <span className="min-w-0 flex-1 truncate">{item.name}</span>
      {item.author === 'agent' && <AgentBadge />}
      <span className="max-w-56 truncate text-xs text-muted-foreground">
        {item.studies
          .map((s) => (s.origin.kind === 'script' ? s.origin.manifest.name : s.origin.type))
          .join(' · ') || t('investment.study.noIndicators', 'No indicators')}
      </span>
      <StudyAction
        label={t('investment.study.deleteTemplate', 'Delete template “{{name}}”', {
          name: item.name
        })}
        onClick={() =>
          setTemplate({ action: 'template-delete', item, layoutRevision, templateVersion })
        }
      >
        <Trash2 className="size-3.5" />
      </StudyAction>
    </CommandItem>
  )
}
