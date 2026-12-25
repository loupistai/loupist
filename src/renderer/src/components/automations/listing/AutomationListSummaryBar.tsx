import { useState } from 'react'
import { ChevronDown, Sparkles } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { cn } from '@/lib/class-names'
import { useTranslate } from '@/i18n/use-translate'
import { AutomationTemplateEmptyState } from '../authoring/AutomationTemplateEmptyState'
import type { AutomationTemplate } from '../authoring/automation-templates'

export function AutomationListSummaryBar({
  groups,
  onOpenCreate
}: {
  groups: readonly { id: string; items: readonly unknown[] }[]
  onOpenCreate: (template?: AutomationTemplate) => void
}): React.JSX.Element {
  const t = useTranslate()
  const [templatesOpen, setTemplatesOpen] = useState(false)
  let activeCount = 0
  let pausedCount = 0
  let attentionCount = 0
  for (const group of groups) {
    if (group.id === 'active') {
      activeCount += group.items.length
    } else if (group.id === 'paused') {
      pausedCount += group.items.length
    } else if (group.id === 'attention') {
      attentionCount += group.items.length
    }
  }

  return (
    <div className="border-b border-border/50 px-(--rail-page-gutter) py-2.5">
      <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-muted-foreground">
          <span className="inline-flex items-center gap-1.5">
            <span className="size-1.5 rounded-full bg-status-success" aria-hidden="true" />
            <span className="font-medium tabular-nums text-foreground">{activeCount}</span>
            <span>{t('auto.components.automations.listGroups.active', 'Active')}</span>
          </span>
          <span className="inline-flex items-center gap-1.5">
            <span
              className="size-1.5 rounded-full border border-muted-foreground"
              aria-hidden="true"
            />
            <span className="font-medium tabular-nums text-foreground">{pausedCount}</span>
            <span>{t('auto.components.automations.listGroups.paused', 'Paused')}</span>
          </span>
          {attentionCount > 0 ? (
            <span className="inline-flex items-center gap-1.5 text-status-warning-text">
              <span className="size-1.5 rounded-full bg-status-warning" aria-hidden="true" />
              <span className="font-medium tabular-nums">{attentionCount}</span>
              <span>
                {t('auto.components.automations.listGroups.attention', 'Needs attention')}
              </span>
            </span>
          ) : null}
          <span className="hidden text-border @3xl:inline" aria-hidden="true">
            |
          </span>
          <span className="hidden @3xl:inline">
            {t('investment.automations.summaryCue', 'Recurring schedules and event triggers')}
          </span>
        </div>
        <Button
          type="button"
          size="xs"
          variant={templatesOpen ? 'secondary' : 'ghost'}
          aria-expanded={templatesOpen}
          onClick={() => setTemplatesOpen((prev) => !prev)}
        >
          <Sparkles className="size-3.5" aria-hidden />
          {t('investment.automations.starterTemplatesTitle', 'Starter templates')}
          <ChevronDown
            className={cn(
              'size-3.5 transition-transform motion-reduce:transition-none',
              templatesOpen && 'rotate-180'
            )}
            aria-hidden
          />
        </Button>
      </div>
      {templatesOpen ? (
        <div className="mt-3 border-t border-border/50 pt-3">
          <AutomationTemplateEmptyState compact onOpenCreate={onOpenCreate} />
        </div>
      ) : null}
    </div>
  )
}
