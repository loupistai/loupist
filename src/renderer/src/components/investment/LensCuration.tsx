import { useState, useId } from 'react'
import { z } from 'zod'
import { toast } from 'sonner'
import { useTranslate } from '@/i18n/use-translate'
import { Switch } from '../ui/switch'
import { createNonSecureContextUuid } from '../../../../shared/identifiers/non-secure-context-uuid'

const state = z.object({
  enabled: z.boolean(),
  available: z.boolean(),
  stamp: z.string(),
  pages: z.array(z.string())
})
async function request(workspace: string, change?: { enabled: boolean; stamp: string }) {
  const api = window.api?.loupist
  if (!api) {
    throw new Error('unavailable')
  }
  return api.knowledge({
    selector: `id:${workspace}`,
    requestId: createNonSecureContextUuid(),
    action: 'world',
    verb: change ? 'curation.configure' : 'curation.settings',
    input: change ? JSON.stringify(change) : undefined
  })
}
export async function loadCuration(workspace: string) {
  return state.parse(await request(workspace))
}
export function LensCuration({
  workspace,
  settings,
  refresh
}: {
  workspace: string
  settings: z.infer<typeof state>
  refresh: () => void
}) {
  const t = useTranslate()
  const description = useId()
  const [busy, setBusy] = useState(false)
  const label = t('investment.wiki.curation', 'AI review suggestions')
  function toggle(enabled: boolean) {
    setBusy(true)
    void request(workspace, { enabled, stamp: settings.stamp })
      .then(
        () => refresh(),
        () => toast.error(t('investment.wiki.curationFailed', 'Could not save review settings.'))
      )
      .finally(() => setBusy(false))
  }
  return (
    <details className="px-2 py-1">
      <summary className="cursor-pointer text-xs">{label}</summary>
      <p id={description} className="my-2 text-xs leading-relaxed text-muted-foreground">
        {settings.available
          ? t(
              'investment.wiki.curationHelp',
              'While idle, send public page text and cited World excerpts to your selected model for up to three pages daily. You review every change. My Notes stays private.'
            )
          : t(
              'investment.wiki.curationSetup',
              'Enable Knowledge and select a background model in World to receive suggestions.'
            )}
      </p>
      <div className="flex items-center justify-between gap-2">
        {settings.enabled ? t('investment.wiki.on', 'On') : t('investment.wiki.off', 'Off')}
        <Switch
          size="compact"
          aria-label={label}
          aria-describedby={description}
          checked={settings.enabled}
          disabled={!settings.available || busy}
          onCheckedChange={toggle}
        />
      </div>
    </details>
  )
}
