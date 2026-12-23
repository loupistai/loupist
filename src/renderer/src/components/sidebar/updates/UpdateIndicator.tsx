import { CircleAlert, CircleCheck, Download, Loader2 } from 'lucide-react'
import {
  getLoupistUpdateLabel,
  openUpdateSettings,
  useLoupistUpdateState
} from '@/app-shell/updates/loupist-updates'
import { AppRailButton, RailItem } from '@/components/app-rail/AppRailButton'
import { useTranslate } from '@/i18n/use-translate'
import { Button } from '@/components/ui/button'

export function UpdateIndicator({ rail, tabStop = false }: { rail?: boolean; tabStop?: boolean }) {
  const state = useLoupistUpdateState()
  const t = useTranslate()
  const { status, failure } = state
  if (!failure && (status === 'idle' || status === 'checking' || status === 'current')) {
    return null
  }
  const label = state.dismissed
    ? t('loupist.updates.show', 'Show update')
    : getLoupistUpdateLabel(state, t)
  const icon = state.dismissed ? (
    <Download className="size-4 text-muted-foreground" />
  ) : failure ? (
    <CircleAlert className="size-4 text-destructive" />
  ) : status === 'ready' ? (
    <CircleCheck className="size-4 text-status-success" />
  ) : status === 'restarting' || status === 'downloading' ? (
    <Loader2 className="size-4 animate-spin motion-reduce:animate-none" />
  ) : (
    <Download className="size-4" />
  )
  return rail ? (
    <RailItem tooltip={label}>
      <AppRailButton
        itemId="updates"
        label={label}
        icon={icon}
        tabStop={tabStop}
        onClick={openUpdateSettings}
      />
    </RailItem>
  ) : (
    <Button
      variant="ghost-muted-inset"
      size="icon-xs"
      aria-label={label}
      title={label}
      onClick={openUpdateSettings}
    >
      {icon}
    </Button>
  )
}
