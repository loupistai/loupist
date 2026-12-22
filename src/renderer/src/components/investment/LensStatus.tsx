import { useTranslate } from '@/i18n/use-translate'
import type { WorldBindingStatus } from '../../../../shared/loupist/lens-wiki'
import { Button } from '../ui/button'
export function LensStatus({
  degraded,
  refresh
}: {
  degraded?: Exclude<WorldBindingStatus, { status: 'ok' }>
  refresh: () => void
}) {
  const t = useTranslate()
  return (
    <div role="status" className="flex items-center gap-2 text-xs text-muted-foreground">
      {degraded?.reason === 'disabled'
        ? t('investment.wiki.bindingDisabled', 'World is off. Turn it on to refresh links.')
        : degraded?.reason === 'setup-required' || degraded?.reason === 'missing-binary'
          ? t('investment.wiki.bindingSetup', 'Set up World to refresh links.')
          : degraded
            ? t(
                'investment.wiki.bindingUnavailable',
                'World links are unavailable. You can keep reading this page.'
              )
            : t('investment.wiki.partial', 'Some page details could not be refreshed.')}
      <Button size="xs" variant="outline" onClick={refresh}>
        {t('common.retry', 'Retry')}
      </Button>
    </div>
  )
}

export function LensUnavailable({ refresh }: { refresh: () => void }) {
  const t = useTranslate()
  return (
    <div className="space-y-2 p-3 text-xs">
      <p role="alert">
        {t(
          'investment.wiki.unavailable',
          'Unable to open this page. Check access or select another page.'
        )}
      </p>
      <Button variant="outline" size="xs" onClick={refresh}>
        {t('investment.wiki.retry', 'Try again')}
      </Button>
    </div>
  )
}
export function LensLoading() {
  const t = useTranslate()
  return (
    <p className="p-3 text-xs text-muted-foreground">
      {t('investment.wiki.loading', 'Opening Lens…')}
    </p>
  )
}
