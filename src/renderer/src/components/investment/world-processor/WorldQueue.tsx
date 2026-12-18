import { useState } from 'react'
import { ListOrdered } from 'lucide-react'
import { toast } from 'sonner'
import { useTranslate } from '@/i18n/use-translate'
import type { WorldProcessingJob } from '../../../../../shared/world-processing'
import { Button } from '../../ui/button'
import { LoadingSpinner } from '../../ui/LoadingSpinner'
import { Popover, PopoverContent, PopoverTrigger } from '../../ui/popover'
import { Tooltip, TooltipContent, TooltipTrigger } from '../../ui/tooltip'
import { useWorldQueue, worldQueueSize } from './use-world-queue'

function QueueItem({ job, workspace }: { job: WorldProcessingJob; workspace: string }) {
  const t = useTranslate()
  const [pending, setPending] = useState(false)
  const cancel = async () => {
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
    <li className="flex items-center gap-2 py-1.5">
      <span dir="auto" className="line-clamp-2 min-w-0 flex-1 wrap-anywhere">
        {job.preview ?? t('investment.processor.otherWorkspace', 'From another workspace')}
      </span>
      {job.cancellable && (
        <Button
          type="button"
          variant="ghost"
          size="xs"
          disabled={pending}
          onClick={() => void cancel()}
        >
          {t('investment.cancel', 'Cancel')}
        </Button>
      )}
    </li>
  )
}

export function WorldQueue({ workspace }: { workspace: string }) {
  const t = useTranslate()
  const queue = useWorldQueue(workspace)
  const count = worldQueueSize(queue)
  const title = t('investment.processor.queueTitle', 'World processing')
  if (!queue) {
    return null
  }
  return (
    <Popover>
      <Tooltip>
        <TooltipTrigger asChild>
          <PopoverTrigger asChild>
            <Button type="button" variant="ghost" size="xs" className="w-12" aria-label={title}>
              {count ? (
                <>
                  <LoadingSpinner className="size-3.5" />
                  <span className="tabular-nums">{count}</span>
                </>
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
        className="w-80"
        onOpenAutoFocus={(event) => event.preventDefault()}
      >
        <div className="scrollbar-sleek max-h-[min(24rem,var(--radix-popover-content-available-height))] space-y-3 overflow-y-auto p-3 text-xs">
          <h2 className="font-semibold">{title}</h2>
          {queue.active && (
            <section>
              <h3 className="flex items-center gap-1.5 text-2xs font-medium text-muted-foreground">
                <LoadingSpinner className="size-3" />
                {t('investment.processor.running', 'In progress')}
              </h3>
              <ul>
                <QueueItem key={queue.active.runId} job={queue.active} workspace={workspace} />
              </ul>
            </section>
          )}
          {queue.queued.length > 0 && (
            <section className="border-t pt-3">
              <h3 className="text-2xs font-medium text-muted-foreground">
                {t('investment.processor.waiting', 'Queued · {{count}}', {
                  count: queue.queued.length
                })}
              </h3>
              <ol className="divide-y divide-border">
                {queue.queued.map((job) => (
                  <QueueItem key={job.runId} job={job} workspace={workspace} />
                ))}
              </ol>
            </section>
          )}
          {!count && (
            <p className="text-muted-foreground">
              {t('investment.processor.idle', 'No items in the queue.')}
            </p>
          )}
        </div>
      </PopoverContent>
    </Popover>
  )
}
