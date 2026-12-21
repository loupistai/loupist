import { useEffect, useId, useRef, useState } from 'react'
import { Plus, Search, Settings2, X } from 'lucide-react'
import { useIntlLocale, useTranslate } from '@/i18n/use-translate'
import { cn } from '@/lib/class-names'
import { Button } from '../ui/button'
import { Checkbox } from '../ui/checkbox'
import { Popover, PopoverContent, PopoverTrigger } from '../ui/popover'
import { Tooltip, TooltipContent, TooltipTrigger } from '../ui/tooltip'
import { searchLocalWatchCatalog, type Choice } from './CatalogReference'
import type { WatchlistViewPrefs } from './investment-view-prefs'
import { resolveWatchDisplay } from './watch-display'
import type { WatchSession } from './watch-session'
import { isValidWatchField } from '../../../../shared/watch-listing'
import { BotRuleButton } from './BotRuleButton'
import { WatchlistCustomFormPopover } from './WatchlistCustomFormPopover'

export function WatchlistControls({
  botWorkspace,
  count,
  query,
  setQuery,
  busy,
  disabled,
  session,
  prefs,
  updatePrefs,
  onSelectCandidate,
  onAddCustom
}: {
  botWorkspace?: string
  count: number
  query: string
  setQuery: (next: string) => void
  busy: boolean
  disabled: boolean
  session?: WatchSession
  prefs: WatchlistViewPrefs
  updatePrefs: (patch: Partial<WatchlistViewPrefs>) => void
  onSelectCandidate: (queryText: string, choice: Choice) => void
  onAddCustom: (fields: { name: string; ticker?: string; market: string; currency: string }) => void
}): React.JSX.Element {
  const t = useTranslate()
  const locale = useIntlLocale()
  const [dropdownOpen, setDropdownOpen] = useState(false)
  const [results, setResults] = useState<Choice[]>([])
  const [searching, setSearching] = useState(false)
  const [highlighted, setHighlighted] = useState(0)
  const inputRef = useRef<HTMLInputElement>(null)
  const containerRef = useRef<HTMLDivElement>(null)
  const listboxId = useId()

  const trimmed = query.trim()
  const invalidQuery = !isValidWatchField(trimmed)
  const showDropdown = dropdownOpen && !!trimmed && !disabled && !invalidQuery

  useEffect(() => {
    if (!trimmed || invalidQuery) {
      setResults([])
      setSearching(false)
      return
    }
    let active = true
    setResults([])
    setHighlighted(0)
    setSearching(true)
    const searchPromise = session ? session.search(trimmed) : searchLocalWatchCatalog(trimmed)
    void searchPromise
      .catch(() => [])
      .then((items) => {
        if (active) {
          setResults(items ?? [])
          setHighlighted(0)
          setSearching(false)
        }
      })
    return () => {
      active = false
    }
  }, [session, trimmed, invalidQuery])

  useEffect(() => {
    if (!dropdownOpen) {
      return
    }
    const handlePointerDown = (event: PointerEvent): void => {
      if (
        containerRef.current &&
        event.target instanceof Node &&
        !containerRef.current.contains(event.target)
      ) {
        setDropdownOpen(false)
      }
    }
    document.addEventListener('pointerdown', handlePointerDown)
    return () => document.removeEventListener('pointerdown', handlePointerDown)
  }, [dropdownOpen])

  const handleChooseCandidate = (choice: Choice): void => {
    setDropdownOpen(false)
    onSelectCandidate(trimmed, choice)
    inputRef.current?.focus()
  }

  const handleAddInlineCustom = (): void => {
    if (!trimmed || !isValidWatchField(trimmed)) {
      return
    }
    setDropdownOpen(false)
    onAddCustom({ name: trimmed, market: '', currency: '' })
    inputRef.current?.focus()
  }

  const totalOptions = results.length + (trimmed ? 1 : 0)

  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-baseline gap-2">
          <h1 className="text-lg font-semibold tracking-tight text-foreground">
            {t('investment.watch', 'Watchlist')}
          </h1>
          <span className="font-mono text-xs tabular-nums text-muted-foreground">{count}</span>
        </div>
        <div className="flex items-center gap-1.5">
          <BotRuleButton
            workspace={botWorkspace}
            source={{ kind: 'watchlist', target: '*' }}
            label={t('investment.watch', 'Watchlist')}
            disabled={busy}
          />
          <WatchlistCustomFormPopover
            disabled={disabled}
            busy={busy}
            initialQuery={trimmed}
            onAddCustom={onAddCustom}
          />

          <Popover>
            <Tooltip>
              <TooltipTrigger asChild>
                <PopoverTrigger asChild>
                  <Button
                    type="button"
                    size="icon-toolbar"
                    variant="ghost"
                    aria-label={t('investment.viewOptions', 'View options')}
                  >
                    <Settings2 />
                  </Button>
                </PopoverTrigger>
              </TooltipTrigger>
              <TooltipContent side="top" sideOffset={4}>
                {t('investment.viewOptions', 'View options')}
              </TooltipContent>
            </Tooltip>
            <PopoverContent align="end" tone="panel" className="w-64">
              <div className="space-y-3 p-3 text-xs">
                <div className="space-y-1.5">
                  <p className="text-2xs font-semibold uppercase tracking-wider text-muted-foreground">
                    {t('investment.watchPrefs.columns', 'Fields')}
                  </p>
                  {(
                    [
                      ['showTicker', t('investment.watchPrefs.ticker', 'Ticker')],
                      ['showExchange', t('investment.watchPrefs.exchange', 'Exchange')],
                      ['showCurrency', t('investment.watchPrefs.currency', 'Currency')],
                      ['showFigi', t('investment.watchPrefs.figi', 'Identifier (FIGI)')],
                      ['showNotes', t('investment.watchPrefs.notes', 'Notes')]
                    ] as const
                  ).map(([key, label]) => (
                    <label key={key} className="flex cursor-pointer items-center gap-2 py-0.5">
                      <Checkbox
                        size="sm"
                        checked={prefs[key]}
                        onCheckedChange={(checked) => updatePrefs({ [key]: checked === true })}
                      />
                      <span className="text-foreground">{label}</span>
                    </label>
                  ))}
                </div>

                <div className="space-y-1.5 border-t border-border pt-2.5">
                  <p className="text-2xs font-semibold uppercase tracking-wider text-muted-foreground">
                    {t('investment.watchPrefs.density', 'Density')}
                  </p>
                  <div className="grid grid-cols-2 gap-1">
                    {(
                      [
                        ['comfortable', t('investment.watchPrefs.comfortable', 'Comfortable')],
                        ['compact', t('investment.watchPrefs.compact', 'Compact')]
                      ] as const
                    ).map(([mode, label]) => (
                      <Button
                        key={mode}
                        type="button"
                        size="xs"
                        variant={prefs.density === mode ? 'secondary' : 'ghost'}
                        onClick={() => updatePrefs({ density: mode })}
                      >
                        {label}
                      </Button>
                    ))}
                  </div>
                </div>

                <div className="space-y-1.5 border-t border-border pt-2.5">
                  <p className="text-2xs font-semibold uppercase tracking-wider text-muted-foreground">
                    {t('investment.watchPrefs.sort', 'Sort')}
                  </p>
                  <div className="grid grid-cols-3 gap-1">
                    {(
                      [
                        ['added', t('investment.watchPrefs.sortAdded', 'Added')],
                        ['name', t('investment.watchPrefs.sortName', 'Name')],
                        ['symbol', t('investment.watchPrefs.sortSymbol', 'Ticker')]
                      ] as const
                    ).map(([sortBy, label]) => (
                      <Button
                        key={sortBy}
                        type="button"
                        size="xs"
                        variant={prefs.sortBy === sortBy ? 'secondary' : 'ghost'}
                        onClick={() => updatePrefs({ sortBy })}
                      >
                        {label}
                      </Button>
                    ))}
                  </div>
                </div>
              </div>
            </PopoverContent>
          </Popover>
        </div>
      </div>

      <div ref={containerRef} className="relative">
        <div className="flex items-center gap-2 rounded-md border border-border bg-background px-2.5 focus-within:border-ring focus-within:ring-2 focus-within:ring-ring/30">
          <Search className="size-3.5 shrink-0 text-muted-foreground" />
          <input
            ref={inputRef}
            type="text"
            role="combobox"
            aria-expanded={showDropdown}
            aria-invalid={invalidQuery}
            aria-controls={showDropdown ? listboxId : undefined}
            aria-autocomplete="list"
            autoComplete="off"
            readOnly={busy || disabled}
            value={query}
            placeholder={
              session
                ? t(
                    'investment.watchSearchPlaceholder',
                    'Search saved listings by ticker or FIGI, or add a label…'
                  )
                : t('investment.watchManualPlaceholder', 'Add a ticker or name as a label…')
            }
            className="h-8 min-w-0 flex-1 bg-transparent text-xs text-foreground placeholder:text-muted-foreground focus:outline-none"
            onFocus={() => setDropdownOpen(true)}
            onChange={(event) => {
              setResults([])
              setQuery(event.target.value)
              setDropdownOpen(true)
            }}
            onKeyDown={(event) => {
              if (
                invalidQuery ||
                event.nativeEvent.isComposing ||
                event.nativeEvent.keyCode === 229
              ) {
                return
              }
              if (event.key === 'ArrowDown' && totalOptions > 0) {
                event.preventDefault()
                setDropdownOpen(true)
                setHighlighted((prev) => (prev + 1) % totalOptions)
              } else if (event.key === 'ArrowUp' && totalOptions > 0) {
                event.preventDefault()
                setDropdownOpen(true)
                setHighlighted((prev) => (prev - 1 + totalOptions) % totalOptions)
              } else if (event.key === 'Enter' && trimmed && !event.repeat) {
                event.preventDefault()
                if (results[highlighted]) {
                  handleChooseCandidate(results[highlighted])
                } else {
                  handleAddInlineCustom()
                }
              } else if (event.key === 'Escape' && showDropdown) {
                event.preventDefault()
                event.stopPropagation()
                setDropdownOpen(false)
              }
            }}
          />
          {query ? (
            <button
              type="button"
              aria-label={t('investment.clearSearch', 'Clear search')}
              className="flex size-5 shrink-0 items-center justify-center rounded text-muted-foreground hover:bg-accent hover:text-foreground"
              onClick={() => {
                setQuery('')
                setDropdownOpen(false)
                inputRef.current?.focus()
              }}
            >
              <X className="size-3.5" />
            </button>
          ) : null}
        </div>

        {invalidQuery && (
          <p role="alert" className="mt-1.5 text-xs text-destructive">
            {t(
              'investment.watchInvalidQuery',
              'Enter up to 256 characters without control or invisible formatting characters.'
            )}
          </p>
        )}
        {showDropdown ? (
          <div
            id={listboxId}
            role="listbox"
            data-watchlist-listbox="true"
            className="scrollbar-sleek absolute inset-x-0 top-full z-30 mt-1 max-h-72 overflow-y-auto rounded-lg border border-border bg-popover p-1 shadow-floating"
          >
            {searching && results.length === 0 ? (
              <p className="px-2.5 py-2 text-xs text-muted-foreground">
                {t('investment.searching', 'Checking local records…')}
              </p>
            ) : null}
            {results.map((choice, index) => {
              const display = resolveWatchDisplay(
                { name: '', market: '', currency: '', candidate: choice.candidate },
                locale
              )
              const meta = [display.ticker, display.exchange].filter(Boolean).join(' · ')
              const active = highlighted === index
              return (
                <button
                  key={choice.candidate.figi}
                  type="button"
                  role="option"
                  aria-selected={active}
                  onMouseEnter={() => setHighlighted(index)}
                  onClick={() => handleChooseCandidate(choice)}
                  className={cn(
                    'flex w-full items-center justify-between gap-3 rounded-md px-2.5 py-2 text-left text-xs transition-colors',
                    active ? 'bg-accent text-accent-foreground' : 'text-foreground hover:bg-accent'
                  )}
                >
                  <span className="flex min-w-0 items-center gap-2">
                    <span className="truncate font-medium">{display.primaryName}</span>
                    {meta ? (
                      <span className="shrink-0 font-mono text-2xs text-muted-foreground">
                        {meta}
                      </span>
                    ) : null}
                  </span>
                  <span className="inline-flex shrink-0 items-center gap-1 text-2xs text-muted-foreground">
                    <Plus className="size-3" />
                    {t('investment.addShort', 'Add')}
                  </span>
                </button>
              )
            })}
            <button
              type="button"
              role="option"
              aria-selected={highlighted === results.length}
              onMouseEnter={() => setHighlighted(results.length)}
              onClick={handleAddInlineCustom}
              className={cn(
                'flex w-full items-center justify-between gap-2 rounded-md px-2.5 py-2 text-left text-xs transition-colors',
                results.length > 0 && 'mt-0.5 border-t border-border',
                highlighted === results.length
                  ? 'bg-accent text-accent-foreground'
                  : 'text-muted-foreground hover:bg-accent hover:text-foreground'
              )}
            >
              <span className="truncate">
                {t('investment.addCustomInline', 'Add "{{name}}" as a manual label', {
                  name: trimmed
                })}
              </span>
              <Plus className="size-3.5 shrink-0" />
            </button>
          </div>
        ) : null}
      </div>
    </div>
  )
}
