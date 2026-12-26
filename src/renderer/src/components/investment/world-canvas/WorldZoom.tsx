import { Maximize2, Minus, Plus } from 'lucide-react'
import { useTranslate } from '@/i18n/use-translate'
import { Button } from '../../ui/button'
export function WorldZoom({
  zoomLabel,
  zoomCentered,
  fit
}: {
  zoomLabel: React.RefObject<HTMLSpanElement | null>
  zoomCentered: (factor: number) => void
  fit: () => void
}) {
  const t = useTranslate()
  return (
    <div className="ml-auto flex items-center gap-1 rounded-xl border bg-card/95 p-1 shadow-xs">
      <Button
        type="button"
        size="icon-xs"
        variant="ghost"
        aria-label={t('investment.worldCanvas.zoomOut', 'Zoom out')}
        onClick={() => zoomCentered(0.85)}
      >
        <Minus className="size-3.5" />
      </Button>
      <span
        ref={zoomLabel}
        className="min-w-10 text-center font-mono text-2xs text-muted-foreground tabular-nums"
      />
      <Button
        type="button"
        size="icon-xs"
        variant="ghost"
        aria-label={t('investment.worldCanvas.zoomIn', 'Zoom in')}
        onClick={() => zoomCentered(1.18)}
      >
        <Plus className="size-3.5" />
      </Button>
      <Button
        type="button"
        size="icon-xs"
        variant="ghost"
        aria-label={t('investment.worldCanvas.fitView', 'Fit graph to view')}
        onClick={fit}
      >
        <Maximize2 className="size-3.5" />
      </Button>
    </div>
  )
}
