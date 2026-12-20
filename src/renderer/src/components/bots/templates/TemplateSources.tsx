import { useTranslate, type Translate } from '@/i18n/use-translate'
import { Button } from '@/components/ui/button'
import { AppMark } from '@/components/investment/bot-apps/investment-app-presentation'
import { Switch } from '@/components/ui/switch'
import type { MarketScope } from '../../../../../shared/bots/bot-template-connectors'
import type { useTemplateSources } from './use-template-sources'

export function marketLabel(scope: MarketScope, t: Translate) {
  switch (scope) {
    case 'all':
      return t('bots.templates.allCategories', 'All')
    case 'global-us':
      return t('bots.desk.us', 'Global / US')
    case 'korea':
      return t('bots.desk.korea', 'Korea')
    case 'crypto':
      return t('bots.desk.crypto', 'Crypto')
  }
}

export function TemplateSources({ sources }: { sources: ReturnType<typeof useTemplateSources> }) {
  const t = useTranslate()
  if (!sources.ready) {
    return (
      <li className="p-2 text-xs text-muted-foreground" aria-busy="true">
        {t('components.native-chat.mcp.loading', 'Loading…')}
      </li>
    )
  }
  const tiers = [
    t('bots.desk.public', 'Public feeds'),
    t('bots.desk.optional', 'Optional sources'),
    t('bots.desk.accounts', 'Accounts and brokers · Read-only · Opt-in')
  ]
  return (
    <li className="space-y-3 p-2 text-xs">
      <div className="flex flex-wrap gap-1">
        {(['all', 'global-us', 'korea', 'crypto'] as const).map((scope) => (
          <Button
            key={scope}
            type="button"
            size="xs"
            variant={sources.scope === scope ? 'secondary' : 'ghost'}
            aria-pressed={sources.scope === scope}
            onClick={() => sources.select(scope)}
          >
            {marketLabel(scope, t)}
          </Button>
        ))}
      </div>
      {tiers.map((label, index) => {
        const rows = sources.rows.filter((row) => row.tier === index)
        return rows.length ? (
          <section key={label}>
            <h4 className="mb-1 font-medium text-muted-foreground">{label}</h4>
            {rows.map(({ app, checked, available }) => (
              <label key={app.id} className="flex items-center justify-between gap-2 py-1">
                <span className="flex min-w-0 items-center gap-2">
                  <AppMark app={app} size="sm" />
                  {app.name}
                </span>
                {available ? (
                  <Switch
                    size="compact"
                    checked={checked}
                    onCheckedChange={(on) => sources.toggle(app.id, on)}
                    aria-label={app.name}
                  />
                ) : (
                  <span className="shrink-0 text-muted-foreground">
                    {t('bots.desk.later', 'Add later')}
                  </span>
                )}
              </label>
            ))}
          </section>
        ) : null
      })}
      <p className="text-muted-foreground">
        {t('bots.desk.hint', 'You can add more sources in the bot’s Apps at any time.')}
      </p>
    </li>
  )
}
