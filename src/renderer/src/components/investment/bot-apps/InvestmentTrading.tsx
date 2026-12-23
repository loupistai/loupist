import { useId } from 'react'
import { useTranslate } from '@/i18n/use-translate'
import { accessBadge } from './investment-app-presentation'
import { Label } from '@/components/ui/label'
import { Switch } from '@/components/ui/switch'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue
} from '@/components/ui/select'

type Environment = 'paper' | 'live'
export function TradingEnvironment({
  environment,
  busy,
  onChange
}: {
  environment: Environment
  busy: boolean
  onChange: (next: Environment) => void
}) {
  const environmentId = useId()
  const t = useTranslate()
  return (
    <div className="flex items-center justify-between gap-3">
      <Label htmlFor={environmentId}>{t('investment.apps.environment', 'Environment')}</Label>
      <Select
        value={environment}
        disabled={busy}
        onValueChange={(next) => {
          if (next === 'live' || next === 'paper') {
            onChange(next)
          }
        }}
      >
        <SelectTrigger id={environmentId}>
          <SelectValue />
        </SelectTrigger>
        <SelectContent>
          <SelectItem value="paper">{t('investment.apps.paper', 'Paper trading')}</SelectItem>
          <SelectItem value="live">{t('investment.apps.live', 'Live trading')}</SelectItem>
        </SelectContent>
      </Select>
    </div>
  )
}
export function TradingAccess({
  canConfigureOrders,
  orders,
  allowOrders,
  environment,
  busy,
  onChange
}: {
  canConfigureOrders: boolean
  orders: boolean
  allowOrders: boolean
  environment: Environment
  busy: boolean
  onChange: (enabled: boolean) => void
}) {
  const ordersId = useId()
  const t = useTranslate()
  return (
    <div className="space-y-2 border-t pt-3">
      {canConfigureOrders ? (
        <div className="flex items-center justify-between gap-3">
          <Label htmlFor={ordersId}>{t('investment.apps.orders', 'Allow orders')}</Label>
          <Switch
            id={ordersId}
            disabled={!allowOrders || busy}
            checked={orders}
            onCheckedChange={onChange}
          />
        </div>
      ) : null}
      {accessBadge(environment, orders, t)}
      {canConfigureOrders && environment === 'live' ? (
        <p className="text-xs text-muted-foreground">
          {allowOrders
            ? t(
                'investment.apps.warning',
                'With orders enabled, live orders go directly to the broker without another confirmation.'
              )
            : t('investment.apps.remote', 'Enable orders on the computer running this connection.')}
        </p>
      ) : null}
    </div>
  )
}
