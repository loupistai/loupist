import { useTranslate } from '@/i18n/use-translate'
import type { WorldPage } from '../../../../../shared/loupist/world-query'
import { Button } from '../../ui/button'
export function WorldPartial({
  resolvedPage,
  refresh
}: {
  resolvedPage: WorldPage
  refresh: () => void
}) {
  const t = useTranslate()
  const partial: WorldPage & {
    omittedEdges?: number
    omittedEdgeCount?: number
    partial?: boolean
  } = resolvedPage
  const omitted = partial.omittedEdges ?? partial.omittedEdgeCount
  return (
    <>
      {' '}
      {!!(omitted || partial.partial || (partial.truncated && partial.cursor === null)) && (
        <div role="status" className="flex items-center gap-2 px-3 text-xs text-muted-foreground">
          {omitted
            ? t(
                'investment.worldCanvas.omitted',
                '{{count}} links omitted. Narrow the search to see more.',
                { count: omitted }
              )
            : t(
                'investment.worldCanvas.partial',
                'Some links are hidden. Narrow the search to see more.'
              )}
          <Button size="xs" variant="outline" onClick={refresh}>
            {t('common.retry', 'Retry')}
          </Button>
        </div>
      )}
    </>
  )
}
