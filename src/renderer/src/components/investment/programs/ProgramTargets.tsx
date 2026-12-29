import { createContext, useContext, useEffect, useState, type ReactNode } from 'react'
import { ChartCandlestick, Link2, Wallet } from 'lucide-react'
import { isRawFigi, resolveWatchDisplay } from '../watch-display'
import { useTranslate, useIntlLocale, type Translate } from '@/i18n/use-translate'
import { createNonSecureContextUuid } from '../../../../../shared/identifiers/non-secure-context-uuid'
import type { Definition, Program } from '../../../../../shared/rpc-contract/program-params'
import { Button } from '../../ui/button'
import { Checkbox } from '../../ui/checkbox'
import { Popover, PopoverContent, PopoverTrigger } from '../../ui/popover'
import { SecuritySurface } from '../../ui/security-surface'

type Targets = NonNullable<Definition['targets']>
export type ProgramTarget = Targets[number]
const empty: Targets = []
const key = (target: ProgramTarget) => `${target.kind}:${target.id}`

const emptyNames = new Map<string, string>()
const Names = createContext<ReadonlyMap<string, string>>(emptyNames)

function readable(value?: string) {
  return value &&
    !/^(?:watch:|[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$)/i.test(value) &&
    !isRawFigi(value)
    ? value
    : undefined
}

async function choices(selector: string, locale: string) {
  const [charts, portfolio, watch] = await Promise.all([
    window.api.assets
      ?.chart({ selector, objectId: 'list', command: { action: 'list' } })
      .catch(() => null),
    window.api.loupist
      ?.portfolio({
        selector,
        action: 'list',
        requestId: createNonSecureContextUuid()
      })
      .catch(() => null),
    window.api.loupist?.programListings?.(selector).catch(() => [])
  ])
  const names = new Map<string, string>()
  const options: Targets = []
  const qualifiers = new Map<string, string>()
  for (const { chartId, asset } of watch ?? []) {
    const { primaryName, exchange, currency } = resolveWatchDisplay(asset, locale)
    const label = readable(primaryName)
    const id = key({ kind: 'chart', id: chartId })
    if (label) {
      names.set(id, label)
    }
    qualifiers.set(id, [exchange, currency].filter(Boolean).join(' · '))
  }
  for (const { id, name, symbol } of charts?.summaries ?? []) {
    const target = { kind: 'chart', id } as const
    const label =
      (name !== id && readable(name)) ||
      names.get(key(target)) ||
      readable(symbol) ||
      readable(name)
    if (label) {
      names.set(key(target), label)
    }
    options.push(target)
  }
  for (const { book, name } of portfolio?.books ?? []) {
    const target = { kind: 'portfolio', id: book } as const
    const label = readable(name)
    if (label) {
      names.set(key(target), label)
    }
    options.push(target)
  }
  const counts = new Map<string, number>()
  for (const name of names.values()) {
    counts.set(name, (counts.get(name) ?? 0) + 1)
  }
  const ordinals = new Map<string, number>()
  for (const [id, name] of names) {
    if (counts.get(name) === 1) {
      continue
    }
    const qualifier = qualifiers.get(id)
    if (qualifier) {
      names.set(id, `${name} · ${qualifier}`)
    } else {
      const index = (ordinals.get(name) ?? 0) + 1
      ordinals.set(name, index)
      names.set(id, `${name} · ${index}`)
    }
  }
  return { names, options: charts && portfolio ? options : null }
}

export function ProgramTargetNames({
  selector,
  programs,
  children
}: {
  selector: string
  programs: Program[]
  children: ReactNode
}) {
  const locale = useIntlLocale()
  const revisions = programs
    .filter((p) => p.targets?.length)
    .map((p) => p.revision)
    .join(',')
  const [snapshot, set] = useState<{ selector: string; names: Map<string, string> }>()
  useEffect(() => {
    if (!revisions) {
      return
    }
    let cancelled = false
    void choices(selector, locale).then(({ names }) => {
      if (!cancelled) {
        set({ selector, names })
      }
    })
    return () => {
      cancelled = true
    }
  }, [selector, revisions, locale])
  return (
    <Names.Provider value={snapshot?.selector === selector ? snapshot.names : emptyNames}>
      {children}
    </Names.Provider>
  )
}

function fallback(t: Translate, target: ProgramTarget, index: number) {
  const kind =
    target.kind === 'chart'
      ? t('investment.kind.chart', 'Chart')
      : t('investment.portfolio', 'Portfolio')
  return `${kind} ${index + 1}`
}

export function ProgramTargets({
  selector,
  value = empty,
  disabled,
  compact = false,
  onSave
}: {
  selector: string
  value?: Targets
  disabled: boolean
  compact?: boolean
  onSave: (targets: Targets) => void
}) {
  const t = useTranslate()
  const locale = useIntlLocale()
  const [open, setOpen] = useState(false)
  const [available, setAvailable] = useState<Awaited<ReturnType<typeof choices>> | null>()
  const [draft, setDraft] = useState<Targets>([])
  useEffect(() => {
    if (!open) {
      return
    }
    let cancelled = false
    void choices(selector, locale).then(
      (result) => {
        if (!cancelled) {
          setAvailable(result.options ? result : null)
        }
      },
      () => {
        if (!cancelled) {
          setAvailable(null)
        }
      }
    )
    return () => {
      cancelled = true
    }
  }, [selector, open, locale])
  const options = new Map(value.map((target) => [key(target), target]))
  for (const target of available?.options ?? []) {
    options.set(key(target), target)
  }
  return (
    <Popover
      open={open}
      onOpenChange={(next) => {
        setDraft(value)
        setAvailable(undefined)
        setOpen(next)
      }}
    >
      <PopoverTrigger asChild>
        <Button type="button" size="xs" variant="ghost" disabled={disabled}>
          <Link2 className={compact ? 'size-3' : 'size-3.5'} />
          {compact
            ? value.length > 0
              ? t('investment.programs.editLinks', 'Edit links')
              : t('investment.programs.linkTargetsAction', 'Link')
            : t('investment.programs.links', 'Link charts and portfolios')}
          {!compact && value.length > 0 && (
            <span className="tabular-nums text-muted-foreground">{value.length}</span>
          )}
        </Button>
      </PopoverTrigger>
      <PopoverContent align="start" wheelScroll className="w-80">
        <SecuritySurface>
          <div className="space-y-2 text-xs">
            {available === null ? (
              <p role="alert">
                {t('investment.programs.linkError', 'Could not load charts and portfolios.')}
              </p>
            ) : available === undefined ? (
              <p>{t('investment.programs.loading', 'Loading…')}</p>
            ) : !options.size ? (
              <p>
                {t(
                  'investment.programs.noTargets',
                  'Save a chart or create a portfolio to link it here.'
                )}
              </p>
            ) : (
              <div className="max-h-56 overflow-y-auto scrollbar-sleek">
                {[...options.values()].map((target, index) => {
                  const checked = draft.some((item) => key(item) === key(target))
                  const Icon = target.kind === 'chart' ? ChartCandlestick : Wallet
                  return (
                    <label
                      key={key(target)}
                      className="flex items-center gap-2 rounded-md px-2 py-1.5 hover:bg-accent"
                    >
                      <Checkbox
                        size="sm"
                        checked={checked}
                        disabled={!checked && draft.length >= 32}
                        onCheckedChange={(next) =>
                          setDraft(
                            next
                              ? [...draft, target]
                              : draft.filter((item) => key(item) !== key(target))
                          )
                        }
                      />
                      <Icon className="size-3.5 shrink-0 text-muted-foreground" />
                      <span className="break-all">
                        {available.names.get(key(target)) ?? fallback(t, target, index)}
                      </span>
                    </label>
                  )
                })}
              </div>
            )}
            <p className="text-muted-foreground">
              {t(
                'investment.programs.linkHint',
                'Shortcuts keep the program running. Sending data requires a separate connection.'
              )}
            </p>
            <div className="flex justify-end gap-1">
              <Button type="button" size="xs" variant="ghost" onClick={() => setOpen(false)}>
                {t('investment.programs.cancel', 'Cancel')}
              </Button>
              <Button
                type="button"
                size="xs"
                disabled={disabled || !available || JSON.stringify(draft) === JSON.stringify(value)}
                onClick={() => {
                  onSave(draft)
                  setOpen(false)
                }}
              >
                {t('investment.programs.saveLinks', 'Save links')}
              </Button>
            </div>
          </div>
        </SecuritySurface>
      </PopoverContent>
    </Popover>
  )
}

const limit = 3
function MoreTargets({ targets }: { targets: Targets }) {
  const t = useTranslate()
  const names = useContext(Names)
  if (targets.length <= limit) {
    return null
  }
  return (
    <Popover>
      <PopoverTrigger asChild>
        <Button type="button" size="xs" variant="secondary" className="shrink-0">
          {t('investment.programs.more', '+{{count}} more', { count: targets.length - limit })}
        </Button>
      </PopoverTrigger>
      <PopoverContent align="start" wheelScroll className="w-72">
        <SecuritySurface>
          <ul className="max-h-64 p-2 overflow-y-auto bg-popover text-popover-foreground text-xs scrollbar-sleek">
            {targets.map((target, i) => {
              const Icon = target.kind === 'chart' ? ChartCandlestick : Wallet
              return (
                <li key={key(target)} className="flex items-center gap-2 px-2 py-1.5">
                  <Icon className="size-3.5 shrink-0 text-muted-foreground" />
                  <span className="[overflow-wrap:anywhere]">
                    {names.get(key(target)) ?? fallback(t, target, i)}
                  </span>
                </li>
              )
            })}
          </ul>
        </SecuritySurface>
      </PopoverContent>
    </Popover>
  )
}

export function ProgramTargetSummary({ targets = empty }: { targets?: Targets }) {
  const names = useContext(Names)
  const t = useTranslate()
  if (!targets.length) {
    return null
  }
  return (
    <div className="flex min-w-0 items-center gap-1.5 text-xs text-muted-foreground">
      <span className="truncate">
        {targets
          .slice(0, limit)
          .map((target, i) => names.get(key(target)) ?? fallback(t, target, i))
          .join(' · ')}
      </span>
      <MoreTargets targets={targets} />
    </div>
  )
}

export function useProgramTargetLabel(): (target: ProgramTarget, index: number) => string {
  const names = useContext(Names)
  const t = useTranslate()
  return (target, index) => names.get(key(target)) ?? fallback(t, target, index)
}

export function ProgramTargetChips({
  targets = empty,
  disabled,
  open
}: {
  targets?: Targets
  disabled: boolean
  open: (target: ProgramTarget, name: string) => void
}) {
  const t = useTranslate()
  const names = useContext(Names)
  const [expanded, setExpanded] = useState(false)
  return (
    <>
      {targets.slice(0, expanded ? undefined : limit).map((target, i) => {
        const Icon = target.kind === 'chart' ? ChartCandlestick : Wallet
        return (
          <Button
            key={key(target)}
            type="button"
            size="pill"
            variant="outline"
            disabled={disabled}
            className="max-w-full"
            onClick={() => open(target, names.get(key(target)) ?? fallback(t, target, i))}
          >
            <Icon className="size-3.5" />
            <span className="truncate">{names.get(key(target)) ?? fallback(t, target, i)}</span>
          </Button>
        )
      })}
      {targets.length > limit && (
        <Button
          type="button"
          size="xs"
          variant="secondary"
          aria-expanded={expanded}
          onClick={() => setExpanded(!expanded)}
        >
          {expanded
            ? t('investment.programs.less', 'Show less')
            : t('investment.programs.more', '+{{count}} more', { count: targets.length - limit })}
        </Button>
      )}
    </>
  )
}
