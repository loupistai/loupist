import type { UpdateStatus } from '../../../../../shared/updater/update-status-types'
import { Progress } from '@/components/ui/progress'
import { useTranslate } from '@/i18n/use-translate'

export function UpdateProgressBar({ status }: { status: UpdateStatus }) {
  const t = useTranslate()
  if (status.state === 'downloading') {
    return (
      <Progress
        aria-label={t('auto.components.UpdateCard.558842597d', 'Downloading Update')}
        value={status.percent}
        className="h-1"
      />
    )
  }
  if (status.state === 'downloaded' && status.installing) {
    return (
      <div
        role="progressbar"
        aria-label={t('sidebarPill.prep', 'Preparing…')}
        className="h-1 w-full overflow-hidden rounded-full bg-primary/20"
      >
        <div className="h-full w-1/3 animate-[skill-update-slide_1.35s_ease-in-out_infinite] rounded-full bg-primary motion-reduce:w-full motion-reduce:animate-none motion-reduce:opacity-40" />
      </div>
    )
  }
  return null
}
