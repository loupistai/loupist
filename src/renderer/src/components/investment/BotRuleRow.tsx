import { useIntlLocale, useTranslate } from '@/i18n/use-translate'
import type { BotRuleView } from '../../../../shared/loupist/bot-rules'
import { Button } from '../ui/button'

export function BotRuleRow({
  rule,
  bot,
  busy,
  removing,
  confirmRemoval,
  openHome,
  change
}: {
  rule: BotRuleView['rules'][number]
  bot?: BotRuleView['bots'][number]
  busy: boolean
  removing: boolean
  confirmRemoval: (confirm: boolean) => void
  openHome: () => void
  change: (action: 'pause' | 'enable' | 'remove') => void
}) {
  const t = useTranslate()
  const locale = useIntlLocale()
  const { enabled } = rule
  const used = rule.consumed
  return (
    <section className="space-y-1.5 py-3 wrap-anywhere" aria-label={rule.name}>
      <h3 className="font-medium">
        <bdi>{rule.name}</bdi>
      </h3>
      <p className="text-xs text-muted-foreground">
        {[
          bot?.name ?? t('investment.botRules.unavailable', 'Bot unavailable'),
          rule.topic,
          rule.workspaceOnly && t('investment.botRules.workspaceOnly', 'This workspace only'),
          used
            ? t('investment.botRules.received', 'Event received')
            : enabled
              ? t('investment.botRules.enabled', 'Enabled')
              : t('investment.botRules.paused', 'Paused'),
          !used && rule.once && t('investment.botRules.once', 'Run on the next event only'),
          rule.lastRunAt &&
            t('investment.botRules.last', 'Last run {{time}}', {
              time: new Date(rule.lastRunAt).toLocaleString(locale)
            })
        ]
          .filter(Boolean)
          .join(' · ')}
      </p>
      {rule.reconnect && !used && (
        <p className="text-xs text-muted-foreground">
          {t(
            'investment.botRules.reconnect',
            'The program changed or is unavailable. Check the program and replace this automation to receive events.'
          )}
        </p>
      )}
      <p className="max-h-24 overflow-y-auto scrollbar-sleek text-xs whitespace-pre-wrap">
        {rule.prompt}
      </p>
      <div className="flex flex-wrap items-center gap-1">
        {removing ? (
          <>
            <Button
              type="button"
              size="xs"
              variant="ghost"
              disabled={busy}
              onClick={() => confirmRemoval(false)}
            >
              {t('investment.botRules.cancel', 'Cancel')}
            </Button>
            <Button
              type="button"
              size="xs"
              variant="destructive"
              disabled={busy}
              onClick={() => change('remove')}
            >
              {t('investment.botRules.confirm', 'Delete automation')}
            </Button>
          </>
        ) : (
          <>
            {bot && (
              <Button type="button" size="xs" variant="ghost" disabled={busy} onClick={openHome}>
                {t('investment.botRules.home', 'View bot chat')}
              </Button>
            )}
            {(!used || rule.once) && (
              <Button
                type="button"
                size="xs"
                variant="outline"
                disabled={busy || (!enabled && (!bot || !!rule.reconnect))}
                onClick={() => change(enabled ? 'pause' : 'enable')}
              >
                {enabled
                  ? t('investment.botRules.pause', 'Pause')
                  : t('investment.botRules.enable', 'Enable')}
              </Button>
            )}
            <Button
              type="button"
              size="xs"
              variant="ghost-muted-destructive"
              disabled={busy}
              onClick={() => confirmRemoval(true)}
            >
              {t('investment.botRules.remove', 'Delete')}
            </Button>
          </>
        )}
      </div>
    </section>
  )
}
