import { useFrontTab } from '@/hooks/use-front-tab'
import {
  ChevronLeft,
  ChevronRight,
  Columns2,
  FileText,
  MessageSquarePlus,
  PanelLeft,
  PanelRight,
  type LucideIcon
} from 'lucide-react'
import { useTranslate } from '@/i18n/use-translate'
import { Button } from '../ui/button'
import { Tooltip, TooltipContent, TooltipTrigger } from '../ui/tooltip'
import { LensSwitcher } from './LensSwitcher'
import type { InvestmentModel } from './investment-context'
import type { LensLibraryPage, LensCall, LensDetail } from './lens-api'

export function LensNavigation({
  model,
  page,
  pending,
  select,
  request,
  version,
  previous,
  nextPages,
  tools,
  asking,
  setAsking,
  mode,
  setMode,
  readOnly,
  pages,
  onLibrary,
  onInspector
}: {
  model: InvestmentModel
  page?: LensDetail['page']
  pending: boolean
  select: (id: string, compare?: boolean, direction?: 'back' | 'forward') => void
  request: LensCall
  version: number
  previous: string[]
  nextPages: string[]
  tools?: React.ReactNode
  asking: boolean
  setAsking: (asking: boolean) => void
  mode: string
  setMode: (mode: string) => void
  readOnly: boolean
  pages: LensLibraryPage[]
  onLibrary: () => void
  onInspector: () => void
}) {
  const active = useFrontTab()
  const t = useTranslate()
  return (
    <header className="flex h-11 shrink-0 items-center gap-1 border-b px-2">
      <NavButton
        className="@2xl:hidden"
        icon={PanelLeft}
        label={t('investment.wiki.pages', 'Lens pages')}
        onClick={onLibrary}
      />
      <NavButton
        icon={ChevronLeft}
        label={t('investment.wiki.back', 'Back')}
        disabled={pending || !previous.length}
        onClick={() => select(previous.at(-1)!, false, 'back')}
      />
      <NavButton
        icon={ChevronRight}
        label={t('investment.wiki.forward', 'Forward')}
        disabled={pending || !nextPages.length}
        onClick={() => select(nextPages.at(-1)!, false, 'forward')}
      />
      <LensSwitcher
        active={active?.id === model.tabId && !!model.tabId}
        pages={pages}
        {...{ request, version, select }}
      />
      <div className="ml-auto flex items-center gap-1">
        {page && !page.restricted && !readOnly && (
          <NavButton
            icon={MessageSquarePlus}
            label={t('investment.wiki.ask', 'Ask Agent')}
            onClick={() => setAsking(!asking)}
            pressed={asking}
          />
        )}
        {page && (
          <NavButton
            icon={mode === 'document' ? Columns2 : FileText}
            label={
              mode === 'document'
                ? t('investment.wiki.compare', 'Compare')
                : t('investment.wiki.document', 'Document')
            }
            onClick={() => setMode(mode === 'document' ? 'compare' : 'document')}
          />
        )}
        {tools}
        {page && (
          <NavButton
            icon={PanelRight}
            label={t('investment.wiki.inspector', 'Page details')}
            onClick={onInspector}
          />
        )}
      </div>
    </header>
  )
}

function NavButton({
  label,
  icon: Icon,
  onClick,
  disabled,
  pressed,
  className
}: {
  label: string
  icon: LucideIcon
  onClick: () => void
  disabled?: boolean
  pressed?: boolean
  className?: string
}) {
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <Button
          className={className}
          variant="muted-field-icon"
          aria-label={label}
          aria-pressed={pressed}
          size="icon-xs"
          onClick={onClick}
          disabled={disabled}
        >
          <Icon />
        </Button>
      </TooltipTrigger>
      <TooltipContent side="top" sideOffset={4}>
        {label}
      </TooltipContent>
    </Tooltip>
  )
}
