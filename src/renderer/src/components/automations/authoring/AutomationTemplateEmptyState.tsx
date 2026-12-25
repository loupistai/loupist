import React from 'react'
import { ArrowRight, Clock, FileText, ListChecks, Network, Plus, Wallet } from 'lucide-react'
import { useIntlLocale, useTranslate } from '@/i18n/use-translate'
import { cn } from '@/lib/class-names'
import { Button } from '@/components/ui/button'
import {
  formatAutomationTemplateSchedule,
  getAutomationTemplates,
  type AutomationTemplate
} from './automation-templates'
import { preloadAutomationsEditorDialog } from '../LazyAutomationsPageEditorDialog'

type AutomationTemplateEmptyStateProps = {
  onOpenCreate: (template?: AutomationTemplate) => void
  compact?: boolean
}

function templateIcon(id: string) {
  switch (id) {
    case 'watchlist-brief-weekday':
      return ListChecks
    case 'filings-monitor-daily':
      return FileText
    case 'world-update-weekly':
      return Network
    case 'portfolio-check-weekly':
      return Wallet
    default:
      return Clock
  }
}

export function AutomationTemplateEmptyState({
  onOpenCreate,
  compact = false
}: AutomationTemplateEmptyStateProps): React.JSX.Element {
  const t = useTranslate()
  const intlLocale = useIntlLocale()
  const templates = getAutomationTemplates()

  return (
    <section
      data-automations-templates=""
      className={cn('@container', compact ? 'space-y-3' : 'space-y-5')}
    >
      {compact ? (
        <div className="flex flex-wrap items-center justify-between gap-2">
          <p className="text-xs text-muted-foreground">
            {t(
              'investment.automations.starterPickHint',
              'Pick a starter template to pre-fill a schedule, then adjust the prompt and cadence.'
            )}
          </p>
          <Button
            type="button"
            variant="outline"
            size="xs"
            onPointerEnter={preloadAutomationsEditorDialog}
            onFocus={preloadAutomationsEditorDialog}
            onClick={() => onOpenCreate()}
          >
            <Plus className="size-3.5" />
            {t('investment.automations.customSchedule', 'Create custom schedule')}
          </Button>
        </div>
      ) : (
        <div className="flex flex-col justify-between gap-4 rounded-xl border border-border bg-card p-5 shadow-xs @2xl:flex-row @2xl:items-center">
          <div className="min-w-0 max-w-2xl space-y-1.5">
            <h2 className="text-base font-semibold tracking-tight text-foreground">
              {t('investment.automations.heroTitle', 'Automate recurring research and monitoring')}
            </h2>
            <p className="text-sm leading-relaxed text-muted-foreground break-keep">
              {t(
                'investment.automations.heroDescription',
                'Schedule agents to check your watchlist, filings, World evidence, or portfolio on any cadence — or trigger runs automatically from chart signals and workspace events.'
              )}
            </p>
          </div>
          <Button
            type="button"
            variant="outline"
            size="sm"
            className="shrink-0 self-start @2xl:self-center"
            onPointerEnter={preloadAutomationsEditorDialog}
            onFocus={preloadAutomationsEditorDialog}
            onClick={() => onOpenCreate()}
          >
            <Plus className="size-3.5" />
            {t('investment.automations.customSchedule', 'Create custom schedule')}
          </Button>
        </div>
      )}

      <div className="space-y-2.5">
        {!compact ? (
          <div className="flex items-center justify-between gap-2">
            <h3 className="text-2xs font-semibold uppercase tracking-wider text-muted-foreground">
              {t('investment.automations.starterTemplatesTitle', 'Starter templates')}
            </h3>
            <span className="text-xs text-muted-foreground">
              {t('investment.automations.templatesClickHint', 'Click any card to customize')}
            </span>
          </div>
        ) : null}
        <div className="grid grid-cols-1 gap-3 @2xl:grid-cols-2 @[72rem]:grid-cols-4">
          {templates.map((template) => {
            const scheduleLabel = formatAutomationTemplateSchedule(template, t, intlLocale)
            const Icon = templateIcon(template.id)
            return (
              <button
                key={template.id}
                type="button"
                data-automation-template={template.id}
                onPointerEnter={preloadAutomationsEditorDialog}
                onFocus={preloadAutomationsEditorDialog}
                onClick={() => onOpenCreate(template)}
                className="group flex min-w-0 flex-col rounded-xl border border-border bg-card p-4 text-left text-card-foreground shadow-xs transition-colors hover:border-ring/50 hover:bg-accent/40 focus-visible:outline-none focus-visible:ring-[3px] focus-visible:ring-ring/50"
              >
                <div className="flex w-full items-start justify-between gap-2">
                  <span className="flex size-7 shrink-0 items-center justify-center rounded-lg bg-muted/80 text-foreground/80">
                    <Icon className="size-3.5" aria-hidden />
                  </span>
                  {scheduleLabel ? (
                    <span className="inline-flex min-w-0 items-center gap-1 rounded-full bg-muted/70 px-2 py-0.5 text-2xs tabular-nums text-muted-foreground">
                      <Clock className="size-3 shrink-0" aria-hidden />
                      <span className="truncate">{scheduleLabel}</span>
                    </span>
                  ) : null}
                </div>
                <div className="mt-3 text-2xs font-semibold uppercase tracking-wider text-muted-foreground">
                  {template.category}
                </div>
                <div className="mt-1 text-sm font-semibold text-foreground">{template.label}</div>
                <div className="mt-1 flex-1 text-xs leading-relaxed text-muted-foreground break-keep">
                  {template.description}
                </div>
                <div className="mt-3.5 flex items-center gap-1 text-xs font-medium text-foreground/80 transition-colors group-hover:text-foreground">
                  <span>
                    {t(
                      'auto.components.automations.AutomationEditorDialogHeader.31f9253920',
                      'Use template'
                    )}
                  </span>
                  <ArrowRight
                    className="size-3.5 transition-transform motion-reduce:transition-none group-hover:translate-x-0.5"
                    aria-hidden
                  />
                </div>
              </button>
            )
          })}
        </div>
      </div>
    </section>
  )
}
