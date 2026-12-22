import { useRef } from 'react'
import { ChartCandlestick, FileText, BookOpen, History } from 'lucide-react'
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
      ChartCandlestick,
      t(
        'loupist.whatsNew.history',
        'Charts support up to 100,000 bars per series and 64 indicators per chart.'
      )
    ],
    [
      FileText,
      t(
        'loupist.whatsNew.articles',
        'World can extract relationships from articles up to 512 KiB each.'
      )
    ],
    [
      BookOpen,
      t('loupist.whatsNew.preview', 'Preview linked Lens pages while articles are processing.')
    ],
    [
      History,
      t(
        'loupist.whatsNew.navigation',
        'Back and Forward follow your page visits, even while a page loads.'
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
        <DialogTitle size="display" className="my-2">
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
