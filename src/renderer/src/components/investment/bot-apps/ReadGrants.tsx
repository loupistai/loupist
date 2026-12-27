import { useEffect, useState } from 'react'
import { useTranslate } from '@/i18n/use-translate'
import { Checkbox } from '@/components/ui/checkbox'
import { Button } from '@/components/ui/button'
import { changed } from '@/components/bots/tools/bot-tools-revision'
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
  const [failed, setFailed] = useState<'load' | 'apply'>()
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
            setFailed(undefined)
          }
        },
        () => {
          if (active) {
            setFailed('load')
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
  const apply = async (value: (GrantSelection & { reconnect?: string }) | undefined) => {
    if (!value || busy) {
      return
    }
    setBusy(true)
    try {
      setPreview(await request({ profileId, apply: value }))
      setFailed(undefined)
    } catch {
      setFailed('apply')
      setPreview(undefined)
    }
    changed()
    setSelection(undefined)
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
  const rows = preview?.bots.filter((b) => !onReview || b.linked || b.issue === 'unavailable') ?? []
  const issues = {
    stale: t('investment.apps.stale', 'Connection changed'),
    unavailable: t('investment.apps.unavailable', 'Couldn’t read this bot’s connections.'),
    private: t('investment.apps.private', 'Requires an active private bot without mirrors.'),
    publicFeed: t('bots.desk.public', 'Public feeds'),
    collision: t('investment.apps.collision', 'Another tool uses this name.')
  }
  const scope = preview?.workspaces ?? profile.workspaces
  return (
    <div className="mb-3 space-y-2 text-xs">
      <p className="font-medium">{t('investment.apps.readAccess', 'Read access')}</p>
      <p className="break-words text-muted-foreground">
        {scope.later && !scope.off.length
          ? t(
              'investment.apps.projects',
              'Projects and private bots that use your MCP servers follow the workspace and agent settings.'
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
        <p role="alert">
          {failed === 'load'
            ? t('investment.apps.loadFailed', 'Couldn’t load saved connections.')
            : t('investment.apps.refresh', 'Reload to check which changes were saved.')}
        </p>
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
            {b.issue ? <span className="text-muted-foreground">{issues[b.issue]}</span> : null}
            {b.orders
              ? ` · ${
                  profile.managed?.meta?.environment === 'paper'
                    ? t('investment.apps.paperOrders', 'Paper trading · Orders allowed')
                    : t('investment.apps.liveOrders', 'Live trading · Orders allowed')
                }`
              : null}
          </label>
          {!onReview && b.issue === 'stale' && preview ? (
            <Button
              type="button"
              variant="outline"
              size="xs"
              className="ml-5"
              disabled={busy || !!selection || profile.keyMissing}
              onClick={() =>
                void apply({
                  review: preview.review,
                  bots: [b.id],
                  workspaces: [],
                  reconnect: b.id
                })
              }
            >
              {t('investment.apps.reconnectRead', 'Reconnect for read access only')}
            </Button>
          ) : null}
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
      {failed || rows.some((b) => b.issue === 'unavailable') ? (
        <Button
          disabled={busy}
          type="button"
          size="sm"
          variant="outline"
          onClick={() => {
            setSelection(undefined)
            setPreview(undefined)
            onReview?.(undefined)
            retry((n) => n + 1)
          }}
        >
          {t('settings.mcpServers.retry', 'Retry')}
        </Button>
      ) : null}
      {!onReview && selection ? (
        <Button
          type="button"
          size="sm"
          variant="outline"
          disabled={busy}
          onClick={() => void apply(selection)}
        >
          {t('investment.apps.use', 'Use saved connection')}
        </Button>
      ) : null}
    </div>
  )
}
