// @protected-copy scope=file
import {
  interruptLabel,
  runLoupistUpdate,
  useLoupistUpdateState
} from '@/app-shell/updates/loupist-updates'
import {
  Dialog,
  DialogTitle,
  DialogDescription,
  DialogHeader,
  DialogContent,
  DialogFooter
} from '@/components/ui/dialog'
import { Button } from '@/components/ui/button'
import { useTranslate } from '@/i18n/use-translate'

export function LoupistUpdateNotice(): React.JSX.Element | null {
  const t = useTranslate()
  const state = useLoupistUpdateState()
  const { review } = state
  if (!review) {
    return null
  }
  const cancel = () => void runLoupistUpdate('cancel', review.token)
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) {
          cancel()
        }
      }}
    >
      <DialogContent surface="security">
        <DialogHeader>
          <DialogTitle>
            {t('loupist.updates.reviewTitle', 'Restart and interrupt this work?')}
          </DialogTitle>
          <DialogDescription>
            {t(
              'loupist.updates.reviewBody',
              'Restarting stops these tasks, declines pending requests and discards unsaved edits. Only programs set to start automatically will resume.'
            )}
          </DialogDescription>
        </DialogHeader>
        <ul className="scrollbar-sleek max-h-[40vh] list-disc space-y-1 overflow-y-auto pl-5 text-sm">
          {review.items.map(({ id, code, label }) => (
            <li key={id} className="break-words">
              {interruptLabel(code, t)} <bdi>{label}</bdi>
            </li>
          ))}
        </ul>
        <DialogFooter>
          <Button variant="ghost" onClick={cancel}>
            {t('loupist.updates.cancelRestart', 'Cancel')}
          </Button>
          <Button onClick={() => void runLoupistUpdate('confirm', review.token)}>
            {t('loupist.updates.restartNow', 'Restart now')}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
