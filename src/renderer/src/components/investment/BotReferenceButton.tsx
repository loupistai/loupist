import { FolderSymlink, RefreshCw } from 'lucide-react'
import { useEffect, useState } from 'react'
import { useMountedRef } from '@/hooks/useMountedRef'
import { useTranslate } from '@/i18n/use-translate'
import { activateAndRevealWorkspaceWithOutcome } from '@/lib/workspace/activation/worktree-activation'
import { Button } from '../ui/button'
import type { Context } from './investment-context'

type Agent = NonNullable<Context['agent']>

async function readSource(bot: Agent) {
  const view = await window.api?.loupist
    ?.botRules?.({ action: 'reference', botId: bot.id })
    .catch(() => undefined)
  const ref = view?.reference
  return ref && ref.workspace === bot.investmentSource?.workspace ? ref : null
}

export function BotReferenceButton({ bot, onOpen }: { bot: Agent; onOpen: () => void }) {
  const t = useTranslate()
  const mounted = useMountedRef()
  const [name, setName] = useState<string | null>()
  const [busy, setBusy] = useState(false)
  useEffect(() => {
    let live = true
    void readSource(bot).then((ref) => {
      if (live) {
        setName(ref?.name ?? null)
      }
    })
    return () => {
      live = false
    }
  }, [bot])

  async function open() {
    setBusy(true)
    const ref = await readSource(bot)
    if (!mounted.current) {
      return
    }
    setBusy(false)
    setName(ref?.name ?? null)
    if (!ref) {
      return
    }
    const outcome = activateAndRevealWorkspaceWithOutcome(ref.workspace, {
      executionHostId: 'local',
      navigationIntent: 'user-open',
      showWorkspaceList: true
    })
    if ('opened' in outcome) {
      onOpen()
    } else if (!outcome.refused.failureNotified) {
      setName(null)
    }
  }

  if (name === undefined) {
    return null
  }
  const Icon = name ? FolderSymlink : RefreshCw
  return (
    <Button
      type="button"
      variant="ghost-inset"
      size="xs"
      className="justify-start"
      disabled={busy}
      onClick={() => void open()}
    >
      <Icon className="size-3.5 text-worktree-sidebar-foreground/70" />
      <span className="truncate">
        {name
          ? t('investment.tree.openSource', 'Open {{workspace}}', { workspace: name })
          : t('investment.tree.retrySource', 'Source unavailable · Retry')}
      </span>
    </Button>
  )
}
