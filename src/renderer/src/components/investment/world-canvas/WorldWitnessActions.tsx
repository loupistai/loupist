import { Trash2 } from 'lucide-react'
import { useIntlLocale, useTranslate } from '@/i18n/use-translate'
import type { WorldHit } from '../../../../../shared/loupist/world-query'
import { Badge } from '../../ui/badge'
import { Button } from '../../ui/button'
import { Tooltip, TooltipContent, TooltipTrigger } from '../../ui/tooltip'

export type WorldEvidenceDisplay = { showDates: boolean; showRevisions: boolean }

export type WitnessActionProps = {
  display: WorldEvidenceDisplay
  onPromote?: (hit: WorldHit, details: React.ReactNode) => void
  onDelete?: (hit: WorldHit) => void
  pendingId: string | null
}

export function WitnessActions({
  hit,
  display,
  onPromote,
  onDelete,
  pendingId
}: WitnessActionProps & { hit: WorldHit }) {
  const t = useTranslate()
  const locale = useIntlLocale()
  const recordedDate = display.showDates && hit.recordedAt.slice(0, 10)
  const formattedDate = recordedDate
    ? new Date(`${recordedDate}T00:00:00Z`).toLocaleDateString(locale, {
        year: 'numeric',
        month: 'short',
        day: 'numeric',
        timeZone: 'UTC'
      })
    : ''

  const remove = t('investment.worldCanvas.deleteFact', 'Remove fact')
  return (
    <div
      data-world-witness={hit.revisionId}
      className="flex flex-wrap items-center justify-end gap-1 text-2xs text-muted-foreground"
    >
      {formattedDate && <span className="tabular-nums">{formattedDate}</span>}
      {display.showRevisions && (
        <span className="font-mono select-text" title={hit.citation.revisionId}>
          {hit.citation.revisionId.slice(0, 8)}
        </span>
      )}
      {hit.promoted && (
        <Badge variant="compactMuted">
          {t('investment.worldCanvas.sharedFact', 'Shared with project chats')}
        </Badge>
      )}
      {hit.canReview && (
        <>
          <Badge variant="compactOutline">
            {t('investment.worldCanvas.legacyPrivate', 'Private · hidden from chats')}
          </Badge>
          {onPromote && !hit.historical && (
            <Button
              type="button"
              size="xs"
              variant="outline"
              disabled={pendingId !== null}
              onClick={() =>
                onPromote(
                  hit,
                  <div className="scrollbar-sleek max-h-52 space-y-2 overflow-y-auto text-sm wrap-anywhere">
                    <p className="font-medium">
                      <bdi>{hit.from}</bdi> · <bdi>{hit.relation.replaceAll('_', ' ')}</bdi> ·{' '}
                      <bdi>{hit.to}</bdi>
                    </p>
                    <blockquote dir="auto" className="whitespace-pre-wrap text-muted-foreground">
                      {hit.excerpt}
                    </blockquote>
                  </div>
                )
              }
            >
              {t('investment.worldCanvas.shareFact', 'Share with project chats')}
            </Button>
          )}
        </>
      )}
      {onDelete && (
        <Tooltip>
          <TooltipTrigger asChild>
            <Button
              type="button"
              size="icon-xs"
              variant="ghost-muted-destructive"
              disabled={pendingId !== null}
              aria-label={remove}
              data-world-delete-witness={hit.revisionId}
              onClick={() => onDelete(hit)}
            >
              <Trash2 className="size-3" />
            </Button>
          </TooltipTrigger>
          <TooltipContent side="top" sideOffset={4}>
            {remove}
          </TooltipContent>
        </Tooltip>
      )}
    </div>
  )
}
