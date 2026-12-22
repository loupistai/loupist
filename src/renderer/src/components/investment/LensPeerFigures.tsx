// @protected-copy scope=file
import { useEffect, useMemo, useState } from 'react'
import { Plus } from 'lucide-react'
import { z } from 'zod'
import { lazyZodSchema } from '../../../../shared/schema/lazy-zod-schema'
import { useIntlLocale, useTranslate } from '@/i18n/use-translate'
import {
  entityRef,
  portableDimension,
  comparisonPeers,
  worldBindingStatus,
  type EntityRef
} from '../../../../shared/loupist/lens-wiki'
import metrics from '../../../../../crates/loupist-knowledge/data/financial_metrics.v1.json'
import { languages } from '../../../../../crates/loupist-knowledge/data/number_scales_units.v1.json'
import { Badge } from '../ui/badge'
import { Button } from '../ui/button'
import { Input } from '../ui/input'
import { Label } from '../ui/label'
import { Popover, PopoverContent, PopoverTrigger } from '../ui/popover'
import type { LensCall, LensDetail } from './lens-api'

const metricNames = new Map(Object.entries(metrics))

export function metricName(metric: string, locale: string) {
  const code = metric.split(':').at(-1)!
  const language = locale.startsWith('zh')
    ? /Hant|TW|HK/.test(locale)
      ? 'zh-Hant'
      : 'zh-Hans'
    : locale.split('-')[0]
  const label = metricNames.get(code)?.[Math.max(0, languages.indexOf(language))]
  if (label || !code.includes('_')) {
    return label ?? metric
  }
  return code.charAt(0).toUpperCase() + code.slice(1).replaceAll('_', ' ')
}

const cellSchema = lazyZodSchema(() =>
  z.object({
    entity: entityRef,
    source: z.enum(['live', 'offline', 'ambiguous', 'unbound']),
    values: z.array(z.string()).optional(),
    period: z.string().optional(),
    observedAt: z.string().optional(),
    contested: z.boolean().optional(),
    imported: z.boolean().optional(),
    witnesses: z
      .array(
        z.object({
          sourceTitle: z.string(),
          excerpt: z.string(),
          value: z.string(),
          observedAt: z.string()
        })
      )
      .optional()
  })
)

const resultSchema = lazyZodSchema(() =>
  z.object({
    worldBindingStatus: worldBindingStatus.optional(),
    total: z.int().nonnegative(),
    rows: z.array(
      z.object({
        dimension: portableDimension,
        mixedPeriods: z.boolean(),
        cells: z.array(cellSchema)
      })
    )
  })
)
type Cell = z.infer<typeof cellSchema>
type Result = z.infer<typeof resultSchema>

export function Reading({
  cell,
  currency,
  unavailable
}: {
  unavailable: boolean
  cell: Cell
  currency?: string
}) {
  const t = useTranslate()
  const locale = useIntlLocale()
  if (cell.source === 'ambiguous' || cell.source === 'unbound') {
    return (
      <span className="text-muted-foreground">
        {cell.source === 'ambiguous'
          ? t('investment.lens.ambiguous', 'Ambiguous')
          : unavailable
            ? t('investment.processor.unavailable', 'Unavailable')
            : t('investment.lens.unbound', 'Unbound')}
      </span>
    )
  }
  const values = (
    <bdi className="font-medium tabular-nums">
      {cell.values?.join(' / ')} {currency}
    </bdi>
  )
  const witnesses = new Map(cell.witnesses?.map((w) => [JSON.stringify(w), w]))
  return (
    <div className="space-y-1">
      {witnesses.size ? (
        <Popover>
          <PopoverTrigger asChild>
            <Button
              size="inlineText"
              variant="link-underlined"
              className="max-w-full text-left whitespace-normal"
            >
              {values}
            </Button>
          </PopoverTrigger>
          <PopoverContent>
            <div className="scrollbar-sleek max-h-72 space-y-3 overflow-y-auto text-xs wrap-anywhere">
              {[...witnesses].map(([key, w]) => (
                <div className="space-y-1 select-text" key={key}>
                  <p className="font-medium">
                    <bdi>{w.sourceTitle}</bdi> · {w.value} {currency}
                  </p>
                  <blockquote dir="auto" className="whitespace-pre-wrap">
                    {w.excerpt}
                  </blockquote>
                  <p className="text-2xs text-muted-foreground">
                    {new Date(w.observedAt).toLocaleString(locale)}
                  </p>
                </div>
              ))}
            </div>
          </PopoverContent>
        </Popover>
      ) : (
        values
      )}
      <div className="flex flex-wrap items-center gap-1">
        <span className="text-2xs tabular-nums text-muted-foreground">{cell.period}</span>
        {cell.contested && (
          <Badge variant="warning">{t('investment.lens.contested', 'Contested')}</Badge>
        )}
        {cell.imported && (
          <Badge variant="compactOutline">{t('investment.lens.imported', 'Imported')}</Badge>
        )}
        {cell.source === 'offline' && (
          <Badge variant="compactMuted">{t('investment.lens.offline', 'Offline snapshot')}</Badge>
        )}
      </div>
      {cell.source === 'offline' && cell.observedAt && (
        <p className="text-2xs text-muted-foreground">
          {new Date(cell.observedAt).toLocaleString(locale)}
        </p>
      )}
    </div>
  )
}

export type CompareProps = {
  detail: LensDetail
  request: LensCall
  refresh: () => void
  readOnly: boolean
}

export function PeerEntry({ detail, request, refresh }: Omit<CompareProps, 'readOnly'>) {
  const t = useTranslate()
  const [name, setName] = useState('')
  const [failed, setFailed] = useState(false)
  const [busy, setBusy] = useState(false)
  const [open, setOpen] = useState(false)
  const { page } = detail
  async function save() {
    setBusy(true)
    setFailed(false)
    try {
      const peer = { key: name.trim(), name: name.trim() }
      await request({
        action: 'page.patch',
        id: page.id,
        expectedRevision: page.revision,
        input: { peers: [...page.peers, peer] }
      })
      setOpen(false)
      setName('')
      refresh()
    } catch {
      setFailed(true)
    }
    setBusy(false)
  }
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <Button variant="ghost-inset" size="xs" disabled={page.peers.length >= 128}>
          <Plus />
          {t('investment.lens.addPeer', 'Add peer')}
        </Button>
      </PopoverTrigger>
      <PopoverContent>
        <form
          className="space-y-3"
          onSubmit={(event) => {
            event.preventDefault()
            void save()
          }}
        >
          <Label className="flex-col items-start">
            {t('investment.lens.peerName', 'Name in World')}
            <Input
              maxLength={256}
              value={name}
              onChange={(event) => setName(event.target.value)}
              disabled={busy}
            />
          </Label>
          {failed && (
            <p role="alert" className="text-xs text-destructive">
              {t('investment.lens.peerFailed', 'Could not save this peer. Refresh and try again.')}
            </p>
          )}
          <Button
            type="submit"
            size="sm"
            disabled={
              busy ||
              !name.trim() ||
              [...page.entities, ...page.peers].some((p) => p.name === name.trim())
            }
          >
            {t('investment.lens.savePeer', 'Save peer to page')}
          </Button>
        </form>
      </PopoverContent>
    </Popover>
  )
}

export function peerList(detail: LensDetail) {
  return comparisonPeers(detail.page, detail.checks)
}

export function useComparisons(
  request: LensCall,
  detail: LensDetail,
  peers: EntityRef[],
  latest: boolean,
  start: number
) {
  const query = useMemo(() => ({ detail, peers, latest, start }), [detail, peers, latest, start])
  const [state, setState] = useState<{ query: typeof query; result?: Result }>()
  useEffect(() => {
    if (!query.peers.length) {
      return
    }
    let live = true
    void request({
      action: 'compare',
      id: query.detail.page.id,
      mode: query.latest ? 'latest' : 'exact',
      input: { peers: query.peers, discover: true, start: query.start }
    })
      .then((value) => resultSchema.parse(value))
      .then((result) => {
        if (live) {
          setState({ query, result })
        }
      })
      .catch(() => {
        if (live) {
          setState({ query })
        }
      })
    return () => {
      live = false
    }
  }, [query, request])
  return state?.query === query ? state : undefined
}
