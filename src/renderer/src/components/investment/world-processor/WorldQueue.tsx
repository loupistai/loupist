import { useId, useRef, useState } from 'react'
import { CircleAlert, CircleCheck, CircleMinus, History, ListOrdered } from 'lucide-react'
import { toast } from 'sonner'
import { cn } from '@/lib/class-names'
import { useTranslate } from '@/i18n/use-translate'
import type {
  WorldProcessingJob,
  WorldProcessingOutcome
} from '../../../../../shared/world-processing'
import { Button } from '../../ui/button'
import { LoadingSpinner } from '../../ui/LoadingSpinner'
import { Popover, PopoverContent, PopoverTrigger } from '../../ui/popover'
import { Tooltip, TooltipContent, TooltipTrigger } from '../../ui/tooltip'
import { useWorldQueue, worldQueueSize } from './use-world-queue'

function QueueItem({ job, workspace }: { job: WorldProcessingJob; workspace?: string }) {
  const t = useTranslate()
  const sourceId = useId()
  const [pending, setPending] = useState(false)
  const cancel = async () => {
    if (!workspace) {
      return
    }
    setPending(true)
    try {
      await window.api.loupist?.worldQueue({ selector: `id:${workspace}`, cancelRunId: job.runId })
    } catch {
      toast.error(
        t(
          'investment.processor.cancelFailed',
          'Could not cancel this item. Check the queue and try again.'
        )
      )
    }
    setPending(false)
  }

  return (
    <li className="flex items-center gap-2 py-2">
      <span id={sourceId} dir="auto" className="line-clamp-2 min-w-0 flex-1 wrap-anywhere">
        {job.preview ?? t('investment.processor.otherWorkspace', 'From another workspace')}
      </span>
      {workspace && job.cancellable && (
        <Button
          type="button"
          variant="ghost-inset"
          size="xs"
          aria-describedby={sourceId}
          disabled={pending}
          onClick={() => void cancel()}
        >
          {t('investment.cancel', 'Cancel')}
        </Button>
      )}
    </li>
  )
}

function RecentItem({ job }: { job: WorldProcessingOutcome }) {
  const t = useTranslate()
  const { status, added } = job
  const failed = status !== 'completed' && status !== 'cancelled'
  const Icon = failed ? CircleAlert : status === 'cancelled' ? CircleMinus : CircleCheck
  const message = {
    completed: added ? null : t('investment.processor.noNew', 'No new facts'),
    cancelled: t('investment.processor.cancelled', 'Canceled'),
    failed: t('investment.processor.failed', 'Extraction failed. Check the source and try again.'),
    unknown: t('investment.processor.unknown', 'No confirmed response from the model.'),
    unavailable: t(
      'investment.processor.modelUnavailable',
      'Model unavailable. Check Knowledge settings.'
    ),
    stale: t('investment.processor.changed', 'Settings or access changed. Try again.')
  }[status]

  return (
    <li className="flex items-start gap-2 py-2">
      <Icon
        aria-hidden="true"
        className={cn(
          'mt-0.5 size-3.5 shrink-0',
          failed ? 'text-destructive' : 'text-muted-foreground'
        )}
      />
      <div className="min-w-0 flex-1 space-y-0.5">
        <p dir="auto" className="line-clamp-2 wrap-anywhere">
          {job.preview}
        </p>
        {added > 0 && (
          <p className="tabular-nums text-muted-foreground">
            {t('investment.processor.added', 'Facts added · +{{count}}', { count: added })}
          </p>
        )}
        {message && (
          <p className={failed ? 'text-destructive' : 'text-muted-foreground'}>{message}</p>
        )}
      </div>
    </li>
  )
}

export function WorldQueue({
  workspace,
  open,
  onOpenChange,
  readOnly
}: {
  workspace: string
  open: boolean
  onOpenChange: (open: boolean) => void
  readOnly?: boolean
}) {
  const t = useTranslate()
  const queue = useWorldQueue(workspace)
  const count = worldQueueSize(queue)
  const heading = useRef<HTMLHeadingElement>(null)
  const title = t('investment.processor.queueTitle', 'World processing')
  if (!queue) {
    return null
  }
  const recent = queue.recent ?? []
  return (
    <Popover open={open} onOpenChange={onOpenChange}>
      <Tooltip>
        <TooltipTrigger asChild>
          <PopoverTrigger asChild>
            <Button type="button" variant="ghost" size="xs" className="w-12" aria-label={title}>
              {count ? (
                <>
                  <LoadingSpinner className="size-3.5" />
                  <span className="tabular-nums">{count}</span>
                </>
              ) : recent.length ? (
                <History className="size-3.5" />
              ) : (
                <ListOrdered className="size-3.5" />
              )}
            </Button>
          </PopoverTrigger>
        </TooltipTrigger>
        <TooltipContent side="top" sideOffset={4}>
          {title}
        </TooltipContent>
      </Tooltip>
      <PopoverContent
        tone="panel"
        align="end"
        aria-label={title}
        className="w-[min(22rem,var(--radix-popover-content-available-width))]"
        onOpenAutoFocus={(event) => {
          event.preventDefault()
          heading.current?.focus({ preventScroll: true })
        }}
      >
        <h2
          ref={heading}
          tabIndex={-1}
          className="px-3 pt-3 pb-1 text-xs font-semibold outline-none"
        >
          {title}
        </h2>
        <div className="scrollbar-sleek max-h-[min(24rem,calc(var(--radix-popover-content-available-height)-2rem))] space-y-2 overflow-y-auto px-3 pt-2 pb-3 text-xs">
          {queue.active && (
            <section>
              <h3 className="flex items-center gap-1.5 text-2xs font-medium text-muted-foreground">
                <LoadingSpinner className="size-3" />
                {t('investment.processor.running', 'In progress')}
              </h3>
              <ul>
                <QueueItem
                  key={queue.active.runId}
                  job={queue.active}
                  workspace={readOnly ? undefined : workspace}
                />
              </ul>
            </section>
          )}
          {queue.queued.length > 0 && (
            <section className="border-t border-border pt-3">
              <h3 className="text-2xs font-medium text-muted-foreground">
                {t('investment.processor.waiting', 'Queued · {{count}}', {
                  count: queue.queued.length
                })}
              </h3>
              <ol className="divide-y divide-border">
                {queue.queued.map((job) => (
                  <QueueItem
                    key={job.runId}
                    job={job}
                    workspace={readOnly ? undefined : workspace}
                  />
                ))}
              </ol>
            </section>
          )}
          {recent.length > 0 && (
            <section className="not-first:border-t not-first:border-border not-first:pt-3">
              <h3 className="text-2xs font-medium text-muted-foreground">
                {t('investment.processor.recent', 'Recent results')}
              </h3>
              <ol aria-live="polite" className="divide-y divide-border">
                {recent.map((job) => (
                  <RecentItem key={job.runId} job={job} />
                ))}
              </ol>
            </section>
          )}
          {!count && !recent.length && (
            <p className="text-muted-foreground">
              {t('investment.processor.idle', 'No items in the queue.')}
            </p>
          )}
        </div>
      </PopoverContent>
    </Popover>
  )
}
