import { Folder } from 'lucide-react'
import { cn } from '@/lib/class-names'
import { useTranslate } from '@/i18n/use-translate'
import type { Context } from '../investment/investment-context'

export function AutomationsScopeBar({
  scope,
  scoped,
  onSelectWorkspaceOnly,
  className
}: {
  scope: Context | null
  scoped: boolean
  onSelectWorkspaceOnly: (workspaceOnly: boolean) => void
  className?: string
}): React.JSX.Element | null {
  const t = useTranslate()
  if (!scope) {
    return null
  }

  return (
    <div data-automations-scope-bar="" className={cn('ml-4 flex shrink-0 items-center', className)}>
      <div className="flex items-center gap-2">
        <div
          role="group"
          aria-label={t('investment.automations.scopeLabel', 'Automation scope')}
          className="inline-flex shrink-0 items-center rounded-md border border-border bg-muted/40 p-0.5"
        >
          <button
            type="button"
            aria-pressed={scoped}
            onClick={() => onSelectWorkspaceOnly(true)}
            className={
              scoped
                ? 'rounded-sm bg-background px-2 py-0.5 text-xs font-medium text-foreground shadow-xs'
                : 'rounded-sm px-2 py-0.5 text-xs text-muted-foreground transition-colors hover:text-foreground'
            }
          >
            {t('investment.programs.here', 'This workspace')}
          </button>
          <button
            type="button"
            aria-pressed={!scoped}
            onClick={() => onSelectWorkspaceOnly(false)}
            className={
              !scoped
                ? 'rounded-sm bg-background px-2 py-0.5 text-xs font-medium text-foreground shadow-xs'
                : 'rounded-sm px-2 py-0.5 text-xs text-muted-foreground transition-colors hover:text-foreground'
            }
          >
            {t('investment.programs.all', 'All')}
          </button>
        </div>

        {scoped && scope.workspaceName ? (
          <span
            title={scope.workspaceName}
            className="inline-flex max-w-44 min-w-0 items-center gap-1.5 rounded-md bg-muted/50 px-2 py-1 text-xs text-muted-foreground"
          >
            <Folder className="size-3.5 shrink-0" />
            <span className="truncate font-medium text-foreground">{scope.workspaceName}</span>
          </span>
        ) : null}
      </div>
    </div>
  )
}
