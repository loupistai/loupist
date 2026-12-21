import { useRef } from 'react'
import { BOT_TEMPLATE_GALLERY } from '../../../../shared/bots/bot-templates'
import { botTemplateWord } from '../../../../shared/bots/bot-template-text'
import type { FeatureTip } from '../../../../shared/feature-education/feature-tips'
import { useIntlLocale, useTranslate } from '@/i18n/use-translate'
import { BotTemplateMascot } from '@/components/bots/templates/BotTemplateMascot'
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

function TeamPreview() {
  const t = useTranslate()
  const locale = useIntlLocale()
  return (
    <div lang={locale} className="flex h-full items-center justify-center px-8">
      <Card size="list" className="w-full max-w-sm">
        <ul className="divide-y divide-border px-5">
          {BOT_TEMPLATE_GALLERY.slice(0, 3).map((template) => (
            <li key={template.id} className="flex items-center gap-4 py-4">
              <BotTemplateMascot template={template} className="size-12 shrink-0 rounded-lg" />
              <div className="min-w-0 wrap-anywhere">
                <p className="text-sm font-medium">{botTemplateWord(template, 'name', t)}</p>
                <p className="mt-1 text-xs leading-relaxed [&:lang(ko)]:break-keep text-muted-foreground">
                  {botTemplateWord(template, 'line', t)}
                </p>
              </div>
            </li>
          ))}
        </ul>
      </Card>
    </div>
  )
}

export function LoupistWhatsNewDialog({
  tip,
  onOpenChange,
  onBrowse
}: {
  tip: FeatureTip
  onOpenChange: (open: boolean) => void
  onBrowse?: () => void
}) {
  const t = useTranslate()
  const locale = useIntlLocale()
  const primary = useRef<HTMLButtonElement>(null)
  return (
    <FeatureTipDialogFrame
      open
      onOpenChange={onOpenChange}
      onOpenAutoFocus={(event) => {
        event.preventDefault()
        primary.current?.focus({ preventScroll: true })
      }}
      visual={<TeamPreview />}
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
          <span className="block">{tip.description}</span>
          <span className="mt-3 block">
            {t(
              'loupist.whatsNew.watchlist',
              'In the private room, ask a bot to add a stock to your watchlist and check it with a teammate.'
            )}
          </span>
          <span className="mt-3 block">
            {t(
              'loupist.whatsNew.automation',
              'When a bot shares an automation, open its details or pause it right in chat.'
            )}
          </span>
        </DialogDescription>
      </DialogHeader>
      <DialogFooter className="mt-6 flex-wrap">
        <DialogClose asChild>
          <Button variant="ghost" ref={onBrowse ? undefined : primary}>
            {t('auto.components.ui.dialog.f26c4baeda', 'Close')}
          </Button>
        </DialogClose>
        {onBrowse && (
          <Button ref={primary} onClick={onBrowse}>
            {tip.ctaLabel}
          </Button>
        )}
      </DialogFooter>
    </FeatureTipDialogFrame>
  )
}
