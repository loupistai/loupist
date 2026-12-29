import { ChevronDown, MessageSquarePlus, Plus } from 'lucide-react'
import { useTranslate } from '@/i18n/use-translate'
import { Button } from '../ui/button'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger
} from '../ui/dropdown-menu'

export type PortfolioRoute = 'record' | 'connect' | 'review' | null

export function PortfolioHeaderControls({
  choosingChat = false,
  showCreate = true,
  hasBooks = false,
  onOpenCreate,
  onSelectRoute,
  onCancelRoute
}: {
  choosingChat?: boolean
  showCreate?: boolean
  hasBooks?: boolean
  onOpenCreate?: () => void
  onSelectRoute: (next: Exclude<PortfolioRoute, null>) => void
  onCancelRoute: () => void
}): React.JSX.Element {
  const t = useTranslate()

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
        {choosingChat ? (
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
      </div>
    </header>
  )
}
