// @protected-copy scope=file
import { useEffect, useId, useRef, useState } from 'react'
import { useTranslate } from '@/i18n/use-translate'
import { cn } from '@/lib/class-names'
import { watchKnowledgeSettings, type KnowledgeSettings } from './chat-knowledge-settings'
import { Switch } from '../ui/switch'

export function ChatKnowledgeSettingsControl({ workspace }: { workspace: string }) {
  return workspace ? <WorkspaceSettings key={workspace} workspace={workspace} /> : null
}

function WorkspaceSettings({ workspace }: { workspace: string }) {
  const t = useTranslate()
  const switchId = useId()
  const api = window.api?.loupist
  const [{ state, busy, failed }, setSettings] = useState<KnowledgeSettings>({
    busy: false,
    failed: false
  })
  const [showProgress, setShowProgress] = useState(false)
  const settings = useRef<ReturnType<typeof watchKnowledgeSettings>>(undefined)

  useEffect(() => {
    if (!busy) {
      return
    }
    const timer = setTimeout(() => setShowProgress(true), 200)
    return () => {
      clearTimeout(timer)
      setShowProgress(false)
    }
  }, [busy])

  useEffect(() => {
    if (!api) {
      return
    }
    const current = watchKnowledgeSettings(workspace, api, setSettings)
    settings.current = current
    return () => {
      settings.current = undefined
      current?.dispose()
    }
  }, [api, workspace])

  if (!api?.chatKnowledge || !state) {
    return null
  }

  const label = t('investment.knowledgeHub.chatKnowledgeLabel', 'Use Knowledge in chats')
  const hint = t(
    'investment.knowledgeHub.chatKnowledgeHint',
    'Chats can save and reuse World and Lens entries here, read entries from other local workspaces with Knowledge on, and send passages to a World model you choose. You can turn Knowledge off per chat.'
  )

  return (
    <div data-chat-knowledge-settings="true" className="space-y-2">
      <div className="flex items-start justify-between gap-3">
        <label htmlFor={switchId} className={cn('min-w-0 space-y-0.5', !busy && 'cursor-pointer')}>
          <span className="block text-2xs font-medium text-foreground">{label}</span>
          <span id={`${switchId}-hint`} className="block text-2xs text-muted-foreground">
            {hint}
          </span>
        </label>
        <Switch
          id={switchId}
          size="compact"
          checked={state.workspaceDefault}
          disabled={busy}
          pending={busy && showProgress ? 'saving' : undefined}
          onCheckedChange={(enabled) => void settings.current?.save(enabled)}
          aria-label={label}
          aria-describedby={`${switchId}-hint`}
        />
      </div>
      {failed && (
        <p role="alert" className="text-2xs text-destructive">
          {t('investment.knowledgeHub.settingsFailed', 'Could not save this setting. Try again.')}
        </p>
      )}
    </div>
  )
}
