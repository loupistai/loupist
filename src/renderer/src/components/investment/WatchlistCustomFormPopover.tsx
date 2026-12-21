import { useState } from 'react'
import { Pencil, Plus } from 'lucide-react'
import { useTranslate } from '@/i18n/use-translate'
import { Button } from '../ui/button'
import { Input } from '../ui/input'
import { Popover, PopoverContent, PopoverTrigger } from '../ui/popover'
import { isValidWatchField, isWatchTicker } from '../../../../shared/watch-listing'

export function WatchlistCustomFormPopover({
  disabled,
  busy,
  initialQuery,
  renameTicker,
  onAddCustom
}: {
  disabled: boolean
  busy: boolean
  renameTicker?: string
  initialQuery: string
  onAddCustom: (fields: { name: string; ticker?: string; market: string; currency: string }) => void
}): React.JSX.Element {
  const t = useTranslate()
  const [open, setOpen] = useState(false)
  const [ticker, setTicker] = useState('')
  const [name, setName] = useState('')
  const [market, setMarket] = useState('')
  const [currency, setCurrency] = useState('')

  const valid =
    !!(name.trim() || ticker.trim()) &&
    (!ticker.trim() || isWatchTicker(ticker.trim())) &&
    [name, market, currency].every(isValidWatchField)

  const submit = (event: React.FormEvent): void => {
    event.preventDefault()
    if (!valid) {
      return
    }
    onAddCustom({
      name: name.trim() || ticker.trim(),
      ticker: ticker.trim() || undefined,
      market: market.trim(),
      currency: currency.trim()
    })
    setName('')
    setTicker('')
    setMarket('')
    setCurrency('')
    setOpen(false)
  }

  return (
    <Popover
      open={open}
      onOpenChange={(next) => {
        setOpen(next)
        if (next && initialQuery && (renameTicker || !name)) {
          setName(initialQuery)
        }
      }}
    >
      <PopoverTrigger asChild>
        {renameTicker ? (
          <Button
            type="button"
            size="icon-xs"
            variant="ghost-muted-inset"
            disabled={disabled || busy}
            aria-label={t('investment.portfolioView.renameAction', 'Rename')}
          >
            <Pencil />
          </Button>
        ) : (
          <Button type="button" size="toolbar" variant="outline" disabled={disabled || busy}>
            <Plus />
            {t('investment.watchCustomAdd', 'Custom')}
          </Button>
        )}
      </PopoverTrigger>
      <PopoverContent align="end" tone="panel" className="w-72">
        <form onSubmit={submit} className="space-y-3 p-3 text-xs">
          <div className="font-medium text-foreground">
            {renameTicker ?? t('investment.watchCustomTitle', 'Add custom or unlisted asset')}
          </div>
          <label className="grid gap-1 text-muted-foreground">
            <span>{t('investment.watchCustomName', 'Asset or company name')}</span>
            <Input
              autoComplete="off"
              maxLength={256}
              required={!!renameTicker}
              placeholder={t('investment.watchCustomNamePlaceholder', 'e.g. XYZ')}
              value={name}
              onChange={(event) => setName(event.target.value)}
            />
          </label>
          {!renameTicker && (
            <>
              <label className="grid gap-1 text-muted-foreground">
                <span>{t('investment.watchPrefs.ticker', 'Ticker')}</span>
                <Input
                  autoComplete="off"
                  maxLength={40}
                  aria-invalid={!!ticker.trim() && !isWatchTicker(ticker.trim())}
                  value={ticker}
                  onChange={(event) => setTicker(event.target.value)}
                />
              </label>
              <div className="grid grid-cols-2 gap-2">
                <label className="grid gap-1 text-muted-foreground">
                  <span>{t('investment.watchCustomExchange', 'Exchange (optional)')}</span>
                  <Input
                    autoComplete="off"
                    maxLength={256}
                    placeholder={t('investment.watchCustomExchangePlaceholder', 'Market code')}
                    value={market}
                    onChange={(event) => setMarket(event.target.value)}
                  />
                </label>
                <label className="grid gap-1 text-muted-foreground">
                  <span>{t('investment.watchCustomCurrency', 'Currency (optional)')}</span>
                  <Input
                    autoComplete="off"
                    maxLength={256}
                    placeholder={t('investment.watchCustomCurrencyPlaceholder', 'e.g. KRW')}
                    value={currency}
                    onChange={(event) => setCurrency(event.target.value)}
                  />
                </label>
              </div>
            </>
          )}
          <div className="flex justify-end gap-1.5 pt-1">
            <Button type="button" size="xs" variant="ghost" onClick={() => setOpen(false)}>
              {t('investment.cancel', 'Cancel')}
            </Button>
            <Button type="submit" size="xs" variant="default" disabled={!valid || busy}>
              {renameTicker ? t('common.save', 'Save') : t('investment.addShort', 'Add')}
            </Button>
          </div>
        </form>
      </PopoverContent>
    </Popover>
  )
}
