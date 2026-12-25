import { appStoreActions } from '@/store/actions'
import { useState } from 'react'
import { ChevronDown, MessageSquarePlus, Plus, Settings2 } from 'lucide-react'
import { useTranslate } from '@/i18n/use-translate'
import { Button } from '../ui/button'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger
} from '../ui/dropdown-menu'
import { Tooltip, TooltipContent, TooltipTrigger } from '../ui/tooltip'
import { Popover, PopoverContent, PopoverTrigger } from '../ui/popover'

export type PortfolioRoute = 'record' | 'connect' | 'review' | null

export function PortfolioHeaderControls({
  route,
  showCreate = true,
  hasBooks = false,
  onOpenCreate,
  onSelectRoute,
  onCancelRoute
}: {
  route: PortfolioRoute
  showCreate?: boolean
  hasBooks?: boolean
  onOpenCreate?: () => void
  onSelectRoute: (next: PortfolioRoute) => void
  onCancelRoute: () => void
}): React.JSX.Element {
  const t = useTranslate()
  const openAutomationsPage = appStoreActions.openAutomationsPage
  const [optionsOpen, setOptionsOpen] = useState(false)

  return (
    <header className="flex flex-wrap items-start justify-between gap-x-6 gap-y-3 @2xl:flex-nowrap">
      <div className="min-w-0 flex-1 space-y-1">
        <h1 className="text-lg font-semibold tracking-tight text-foreground">
          {t('investment.portfolioHeading', 'Portfolio')}
        </h1>
        <p className="max-w-2xl text-xs leading-relaxed text-muted-foreground break-keep">
          {showCreate
            ? t(
                'investment.portfolioView.subtitle',
                'Track holdings, cash, and unrealized P&L across global markets and currencies — shared across projects in this profile.'
              )
            : t(
                'investment.portfolioView.subtitleReadOnly',
                'Review holdings, cash balances, and unrealized P&L across global markets and currencies.'
              )}
        </p>
      </div>

      <div className="flex shrink-0 items-center gap-1.5">
        {route ? (
          <Button type="button" size="sm" variant="ghost" onClick={onCancelRoute}>
            {t('investment.close', 'Close')}
          </Button>
        ) : (
          <>
            {showCreate && onOpenCreate ? (
              <Button
                type="button"
                size="sm"
                variant="default"
                data-portfolio-create-trigger="true"
                onClick={onOpenCreate}
              >
                <Plus className="size-3.5" />
                {t('investment.portfolioView.newPortfolio', 'New portfolio')}
              </Button>
            ) : null}
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <Button
                  type="button"
                  size="sm"
                  variant={showCreate && onOpenCreate ? 'outline' : 'default'}
                >
                  <MessageSquarePlus className="size-3.5" />
                  {t('investment.portfolioView.updateViaChat', 'Update via chat')}
                  <ChevronDown className="size-3.5 text-muted-foreground" />
                </Button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end" className="w-60">
                <DropdownMenuItem onSelect={() => onSelectRoute('record')}>
                  {t('investment.record', 'Describe holdings in chat')}
                </DropdownMenuItem>
                <DropdownMenuItem onSelect={() => onSelectRoute('connect')}>
                  {t('investment.connect', 'Plan a read-only connection')}
                </DropdownMenuItem>
                {hasBooks ? (
                  <>
                    <DropdownMenuSeparator />
                    <DropdownMenuItem onSelect={() => onSelectRoute('review')}>
                      {t('investment.portfolioView.askReview', 'Ask agent to review portfolio')}
                    </DropdownMenuItem>
                  </>
                ) : null}
              </DropdownMenuContent>
            </DropdownMenu>
          </>
        )}

        <Popover open={optionsOpen} onOpenChange={setOptionsOpen}>
          <Tooltip>
            <TooltipTrigger asChild>
              <PopoverTrigger asChild>
                <Button
                  type="button"
                  size="icon-sm"
                  variant="ghost"
                  aria-label={t('investment.viewOptions', 'View options')}
                >
                  <Settings2 className="size-3.5" />
                </Button>
              </PopoverTrigger>
            </TooltipTrigger>
            <TooltipContent side="top" sideOffset={4}>
              {t('investment.viewOptions', 'View options')}
            </TooltipContent>
          </Tooltip>
          <PopoverContent tone="panel" align="end" className="w-72">
            <div className="space-y-3 p-3 text-xs">
              <div className="space-y-1.5">
                <p className="text-2xs text-muted-foreground">
                  {t(
                    'investment.portfolioView.connectGuide',
                    'Paste holdings in chat, connect a read-only MCP server, or sync with My code.'
                  )}
                </p>
                <Button
                  type="button"
                  size="xs"
                  variant="outline"
                  className="w-full justify-start"
                  onClick={() => {
                    setOptionsOpen(false)
                    onSelectRoute('connect')
                  }}
                >
                  {t('investment.askToConnect', 'Ask AI to connect')}
                </Button>
              </div>
              <div className="border-t border-border pt-2">
                <Button
                  type="button"
                  size="xs"
                  variant="ghost"
                  className="w-full justify-start"
                  onClick={() => {
                    setOptionsOpen(false)
                    openAutomationsPage()
                  }}
                >
                  {t('investment.alertRule.manage', 'Open Automations')}
                </Button>
              </div>
            </div>
          </PopoverContent>
        </Popover>
      </div>
    </header>
  )
}
