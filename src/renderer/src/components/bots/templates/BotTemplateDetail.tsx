// A template's detail: what it is, what its bot posts, what it does first, and what it comes with. Its
// header (picture, name, line, Use template…) stays pinned; the rest scrolls under it.
import { useState } from 'react'
import { BadgeCheck } from 'lucide-react'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { cn } from '@/lib/class-names'
import { useTranslate } from '@/i18n/use-translate'
import { resolveTemplateConnectors } from '../../../../../shared/bots/bot-template-connectors'
import { botTemplate, type BotTemplate } from '../../../../../shared/bots/bot-templates'
import { botTemplateWord } from '../../../../../shared/bots/bot-template-text'
import { BotTemplateComesWith, BotTemplateComesWithHeading } from './BotTemplateComesWith'
import { BotTemplateMascot } from './BotTemplateMascot'
import { botTemplateCategoryLabel } from './bot-template-labels'

const SECTION_TITLE = 'mb-1.5 text-xs font-medium text-muted-foreground'

export function BotTemplateNeedsSetupBadge(): React.JSX.Element {
  const t = useTranslate()
  return (
    <Badge variant="referenceLabel">{t('bots.templates.eventUpdates', 'Optional alerts')}</Badge>
  )
}

export function BotTemplateDetail({
  template,
  onUse,
  onSelect
}: {
  template: BotTemplate
  onUse: () => void
  onSelect: (template: BotTemplate) => void
}): React.JSX.Element {
  const t = useTranslate()
  const [scrolled, setScrolled] = useState(false)
  const publicFeeds = resolveTemplateConnectors(template, [], 'all')
    .filter((row) => row.tier === 0)
    .map((row) => row.app.name)
  const names: Record<string, string> = {
    filings: t('bots.desk.filings', 'Filings'),
    market: t('bots.desk.market', 'Market data'),
    macro: t('bots.desk.macro', 'Economic data'),
    broker: t('bots.desk.broker', 'Accounts'),
    crypto: t('bots.desk.crypto', 'Crypto'),
    'My Rules': t('bots.desk.rules', 'My Rules'),
    'Needs you': t('bots.desk.needs', 'Needs you'),
    Watchlist: t('bots.desk.watch', 'Watchlist'),
    Portfolio: t('bots.desk.portfolio', 'Portfolio'),
    'My code': t('bots.desk.code', 'My code'),
    Chart: t('bots.desk.chart', 'Chart')
  }
  const name = botTemplateWord(template, 'name', t)
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div
        className={cn(
          'flex shrink-0 flex-col gap-2.5 border-b border-transparent px-6 pt-4 pb-3',
          scrolled && 'border-border'
        )}
      >
        <div className="flex items-center gap-3">
          <BotTemplateMascot template={template} className="size-14 rounded-xl" />
          <div className="min-w-0">
            <h2 className="flex items-center gap-2 text-lg font-semibold text-foreground">
              <span className="break-words leading-tight">{name}</span>
              {template.needsSetup ? <BotTemplateNeedsSetupBadge /> : null}
            </h2>
            <p className="flex flex-wrap items-center gap-x-1.5 text-xs text-muted-foreground">
              <span>{botTemplateCategoryLabel(template.category, t)}</span>
              <span className="inline-flex items-center gap-1">
                <span aria-hidden="true">·</span>
                {t('bots.templates.publisher', 'by Loupist')}
                <BadgeCheck
                  className="size-3.5 shrink-0 text-callout-note"
                  role="img"
                  aria-label={t('bots.templates.official', 'Official Loupist template')}
                />
              </span>
            </p>
          </div>
        </div>
        <p className="text-sm text-foreground">{botTemplateWord(template, 'line', t)}</p>
        {template.surfaces && (
          <div className="flex flex-wrap gap-1">
            {template.surfaces.map((surface) => (
              <Badge variant="secondary" key={surface}>
                {names[surface] ?? surface}
              </Badge>
            ))}
          </div>
        )}
        <Button type="button" onClick={onUse}>
          {t('bots.templates.useTemplate', 'Use template…')}
        </Button>
      </div>
      <div
        role="region"
        aria-label={t('bots.templates.aboutTemplate', 'About {{name}}', { name })}
        onScroll={(event) => setScrolled(event.currentTarget.scrollTop > 0)}
        className="flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto px-6 pb-8 scrollbar-sleek [&>*]:shrink-0"
      >
        <div className="rounded-lg border border-border bg-muted/40 p-3">
          <p className="flex items-center gap-1.5 text-xs text-muted-foreground">
            <BotTemplateMascot template={template} className="size-4 rounded" />
            <span className="font-medium text-foreground">{name}</span>
            {t('bots.templates.inItsChat', 'in its chat')}
          </p>
          {(['example1', 'example2'] as const).map((field) => (
            <p key={field} className="mt-1.5 text-sm text-foreground">
              {botTemplateWord(template, field, t)}
            </p>
          ))}
        </div>
        <section>
          <h3 className={SECTION_TITLE}>{t('bots.templates.firstMission', 'First mission')}</h3>
          <p className="text-sm text-foreground">{botTemplateWord(template, 'firstChat', t)}</p>
        </section>
        {template.needsSetup ? (
          <section className="rounded-md border border-border bg-muted/40 p-3">
            <h3 className={SECTION_TITLE}>{t('bots.templates.eventUpdates', 'Optional alerts')}</h3>
            <p className="text-sm text-foreground">{botTemplateWord(template, 'needsSetup', t)}</p>
          </section>
        ) : null}
        {[template.schedules, template.events, template.skills, template.connectors].some(
          (parts) => parts.length > 0
        ) && (
          <section>
            <BotTemplateComesWithHeading />
            {template.connectorSlots && (
              <p className="mb-1 text-xs text-muted-foreground">
                {template.connectorSlots.map((s) => names[s]).join(' · ')} ·{' '}
                {t('bots.desk.free', 'No keys needed to start')}
                {publicFeeds.length > 0 && (
                  <span className="mt-1 block">{publicFeeds.join(' · ')}</span>
                )}
              </p>
            )}
            <BotTemplateComesWith template={template} />
          </section>
        )}
        {template.pairsWith && (
          <section>
            <h3 className={SECTION_TITLE}>{t('bots.desk.pairs', 'Pairs well with')}</h3>
            <div className="flex flex-wrap gap-1.5">
              {template.pairsWith.map((id) => {
                const partner = botTemplate(id)
                return (
                  partner && (
                    <Button key={id} size="xs" variant="outline" onClick={() => onSelect(partner)}>
                      <BotTemplateMascot template={partner} className="size-4 rounded" />
                      {botTemplateWord(partner, 'name', t)}
                    </Button>
                  )
                )
              })}
            </div>
          </section>
        )}
      </div>
    </div>
  )
}
