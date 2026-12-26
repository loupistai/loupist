import { useRef } from 'react'
import { ChartCandlestick, GitCompareArrows, Terminal, Wallet } from 'lucide-react'
import { useInvestmentContext } from '../investment/investment-context'
import { openWorkspaceObject } from '../investment/workspace-object-opener'
import { defaultChartRef } from '../investment/workspace-object-ref'
import type { FeatureTip } from '../../../../shared/feature-education/feature-tips'
import { useIntlLocale, useTranslate } from '@/i18n/use-translate'
import { LoupistMark } from '@/components/icons/LoupistLogo'
import { Button } from '@/components/ui/button'
import { Card } from '@/components/ui/card'
import {
  DialogClose,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle
} from '@/components/ui/dialog'
import { FeatureTipDialogFrame } from './FeatureTipDialogFrame'

function WorkspaceUpdates() {
  const t = useTranslate()
  const locale = useIntlLocale()
  const updates = [
    [
      GitCompareArrows,
      t(
        'loupist.whatsNew.worldLensIdentity',
        'Merge or keep entities separate in World and review readable Lens diffs while My Notes stays untouched.'
      )
    ],
    [
      ChartCandlestick,
      t(
        'loupist.whatsNew.chartTimeframes',
        'Keep headline Change % aligned across charts and Watchlist while live 1m feeds stitch into 1D, 1W, and 1M bars.'
      )
    ],
    [
      Wallet,
      t(
        'loupist.whatsNew.portfolioCurrency',
        'Track multi-currency holdings in a focused single-column Portfolio with exact native totals and calm approval cards.'
      )
    ],
    [
      Terminal,
      t(
        'loupist.whatsNew.automationsMyCode',
        'Run local scripts in My code separately from Bots and Automations, with automatic file-change checks before auto-start.'
      )
    ]
  ] as const
  return (
    <div lang={locale} className="flex h-full items-center justify-center px-8">
      <Card size="list" className="max-h-full w-full max-w-sm">
        <ul className="scrollbar-sleek divide-y divide-border overflow-y-auto px-5">
          {updates.map(([Icon, text]) => (
            <li key={text} className="flex items-center gap-3 py-3 text-sm [&:lang(ko)]:break-keep">
              <Icon className="size-5 shrink-0 text-muted-foreground" aria-hidden />
              {text}
            </li>
          ))}
        </ul>
      </Card>
    </div>
  )
}

export function LoupistWhatsNewDialog({
  tip,
  onOpenChange
}: {
  tip: FeatureTip
  onOpenChange: (open: boolean) => void
}) {
  const t = useTranslate()
  const locale = useIntlLocale()
  const context = useInvestmentContext()
  const scope = context?.kind === 'project' && context.host === 'local' ? context : null
  const primary = useRef<HTMLButtonElement>(null)
  return (
    <FeatureTipDialogFrame
      open
      onOpenChange={onOpenChange}
      onOpenAutoFocus={(event) => {
        event.preventDefault()
        primary.current?.focus({ preventScroll: true })
      }}
      wide
      visual={<WorkspaceUpdates />}
      visualClassName="max-md:hidden"
    >
      <DialogHeader lang={locale} className="text-left">
        <div className="flex items-center gap-2 text-xs font-medium text-muted-foreground">
          <LoupistMark className="size-4" aria-hidden />
          {t('loupist.whatsNew.label', 'What’s new in Loupist')}
        </div>
        <DialogTitle size="display" className="my-2 [&:lang(ko)]:break-keep">
          {tip.title}
        </DialogTitle>
        <DialogDescription className="wrap-anywhere [&:lang(ko)]:break-keep">
          {tip.description}
        </DialogDescription>
      </DialogHeader>
      <div className="mt-3 md:hidden">
        <WorkspaceUpdates />
      </div>
      <DialogFooter className="mt-6 flex-wrap">
        <DialogClose asChild>
          <Button variant="ghost" ref={scope ? undefined : primary}>
            {t('auto.components.ui.dialog.f26c4baeda', 'Close')}
          </Button>
        </DialogClose>
        {scope && (
          <Button
            ref={primary}
            onClick={() => {
              onOpenChange(false)
              openWorkspaceObject(scope, defaultChartRef(t), 'focus', { kind: 'user' })
            }}
          >
            {tip.ctaLabel}
          </Button>
        )}
      </DialogFooter>
    </FeatureTipDialogFrame>
  )
}
