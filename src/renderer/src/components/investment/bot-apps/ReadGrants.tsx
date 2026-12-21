import { useEffect, useState } from 'react'
import { useTranslate } from '@/i18n/use-translate'
import { Checkbox } from '@/components/ui/checkbox'
import { Button } from '@/components/ui/button'
import { changed } from '@/components/bots/bot-tools-revision'
import type { ReadGrantPreview } from '../../../../../shared/loupist/bridge'
import type { McpServer } from '../../../../../shared/mcp-servers/mcp-servers'

export type GrantSelection = { review: string; bots: string[]; workspaces: string[] }
export function ReadGrants({
  profile,
  onReview,
  canRotate = true
}: {
  profile: McpServer
  onReview?: (value: GrantSelection | undefined) => void
  canRotate?: boolean
}) {
  const t = useTranslate()
  const [preview, setPreview] = useState<ReadGrantPreview>()
  const [selection, setSelection] = useState<GrantSelection>()
  const [retries, retry] = useState(0)
  const [failed, setFailed] = useState(false)
  const [busy, setBusy] = useState(false)
  const request = window.api?.loupist?.investmentGrants
  const profileId = profile.id
  useEffect(() => {
    let active = true
    if (request) {
      void request({ profileId }).then(
        (value) => {
          if (active) {
            setPreview(value)
            setFailed(false)
          }
        },
        () => {
          if (active) {
            setFailed(true)
          }
        }
      )
    }
    return () => {
      active = false
    }
  }, [profileId, request, retries])
  if (!request) {
    return null
  }
  const apply = async () => {
    if (!selection) {
      return
    }
    setBusy(true)
    try {
      setPreview(await request({ profileId, apply: selection }))
      changed()
      setSelection(undefined)
      setFailed(false)
    } catch {
      setFailed(true)
    }
    setBusy(false)
  }
  const toggle = (id: string, field: 'bots' | 'workspaces') => {
    if (!preview) {
      return
    }
    const next = selection ?? { review: preview.review, bots: [], workspaces: [] }
    const ids = next[field]
    const result = {
      ...next,
      [field]: ids.includes(id) ? ids.filter((k) => k !== id) : [...ids, id]
    }
    const value = result.bots.length || result.workspaces.length ? result : undefined
    setSelection(value)
    onReview?.(value)
  }
  const rows = preview?.bots.filter((b) => !onReview || b.linked) ?? []
  const scope = preview?.workspaces ?? profile.workspaces
  return (
    <div className="mb-3 space-y-2 text-xs">
      <p className="font-medium">{t('investment.apps.readAccess', 'Read access')}</p>
      <p className="break-words text-muted-foreground">
        {scope.later && !scope.off.length
          ? t(
              'investment.apps.projects',
              'All project workspaces get read-only access. You can change this in Settings.'
            )
          : scope.later
            ? t('investment.apps.allExcept', 'All workspaces except {{names}}', {
                names: scope.off.join(', ') || '—'
              })
            : t('investment.apps.selectedOnly', 'Selected workspaces · {{names}}', {
                names: scope.on.join(', ') || '—'
              })}
      </p>
      {failed ? (
        <Button
          type="button"
          size="sm"
          variant="outline"
          onClick={() => {
            setSelection(undefined)
            onReview?.(undefined)
            retry((n) => n + 1)
          }}
        >
          {t('settings.mcpServers.retry', 'Retry')}
        </Button>
      ) : null}
      {rows.map((b) => (
        <div key={b.id} className="space-y-1">
          <label className="flex items-center gap-2">
            <Checkbox
              size="sm"
              disabled={
                busy || !b.eligible || (!onReview && b.linked) || (!!onReview && !canRotate)
              }
              checked={(!onReview && b.linked) || !!selection?.bots.includes(b.id)}
              onCheckedChange={() => toggle(b.id, 'bots')}
            />
            {b.name}
            {b.orders
              ? ` · ${
                  profile.managed?.meta?.environment === 'paper'
                    ? t('investment.apps.paperOrders', 'Paper trading · Orders allowed')
                    : t('investment.apps.liveOrders', 'Live trading · Orders allowed')
                }`
              : null}
          </label>
          {!onReview && b.workspace ? (
            <label className="flex items-center gap-2 pl-5 text-muted-foreground">
              <Checkbox
                size="sm"
                disabled={busy || b.enabled}
                checked={!!b.enabled || !!selection?.workspaces.includes(b.id)}
                onCheckedChange={() => toggle(b.id, 'workspaces')}
              />
              <span className="break-all">{b.workspace}</span>
            </label>
          ) : null}
        </div>
      ))}
      {!onReview && selection ? (
        <Button
          type="button"
          size="sm"
          variant="outline"
          disabled={busy}
          onClick={() => void apply()}
        >
          {t('investment.apps.use', 'Use saved connection')}
        </Button>
      ) : null}
    </div>
  )
}
