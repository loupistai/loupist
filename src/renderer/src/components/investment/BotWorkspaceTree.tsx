import { RefreshCw } from 'lucide-react'
import { useEffect, useRef, useState } from 'react'
import { useMountedRef } from '@/hooks/useMountedRef'
import { useTranslate } from '@/i18n/use-translate'
import { activateAndRevealWorkspaceWithOutcome } from '@/lib/workspace/activation/worktree-activation'
import { useAppStore } from '@/store'
import type { Bot } from '../../../../shared/bot-types'
import { LOUPIST_BOT_TEMPLATES } from '../../../../shared/bots/bot-template-catalog/loupist'
import { Button } from '../ui/button'
import {
  resolveInvestmentContextSnapshot,
  useReferencedProject,
  type Context
} from './investment-context'
import { workspaceKey } from './investment-state'
import { WorkspaceObjectTree } from './WorkspaceObjectTree'

type Props = { bot: Bot; onOpen: () => void }

export function BotWorkspaceTree({ bot, onOpen }: Props) {
  const t = useTranslate()
  if (bot.investmentSource) {
    return <LinkedWorkspace bot={bot} workspace={bot.investmentSource.workspace} onOpen={onOpen} />
  }
  if (!LOUPIST_BOT_TEMPLATES.some((role) => role.id === bot.templateId)) {
    return null
  }
  return (
    <p className="mt-auto border-t border-worktree-sidebar-section-divider px-3 py-2 text-xs text-worktree-sidebar-foreground/70">
      {t(
        'investment.tree.chooseSource',
        'Tell this bot which project and workspace to use in Home Chat.'
      )}
    </p>
  )
}

async function linked(botId: string, workspace: string) {
  const view = await window.api?.loupist
    ?.botRules?.({ action: 'reference', botId })
    .catch(() => undefined)
  return view?.reference?.workspace === workspace
}

function LinkedWorkspace({ bot, workspace, onOpen }: Props & { workspace: string }) {
  const t = useTranslate()
  const mounted = useMountedRef()
  const scope = useReferencedProject(workspace)
  const [verified, setVerified] = useState<{ scope: Context | null; valid: boolean }>()
  const [retry, setRetry] = useState(0)
  const request = useRef(0)
  useEffect(() => {
    let live = true
    void linked(bot.id, workspace).then((ok) => {
      if (live) {
        setVerified({ scope, valid: ok })
      }
    })
    return () => {
      live = false
    }
  }, [bot, workspace, scope, retry])

  if (verified?.scope !== scope) {
    return null
  }
  if (!verified.valid || !scope) {
    return (
      <div className="mt-auto border-t border-worktree-sidebar-section-divider px-2 py-2">
        <Button
          type="button"
          variant="ghost-inset"
          size="xs"
          className="w-full justify-start"
          onClick={() => {
            setVerified(undefined)
            setRetry((value) => value + 1)
          }}
        >
          <RefreshCw className="size-3.5 text-worktree-sidebar-foreground/70" />
          <span className="truncate">
            {t('investment.tree.retrySource', 'Source unavailable · Retry')}
          </span>
        </Button>
      </div>
    )
  }

  const openProject = async (open?: () => void) => {
    const ticket = ++request.current
    const valid = await linked(bot.id, workspace)
    if (!mounted.current || ticket !== request.current) {
      return
    }
    const active = resolveInvestmentContextSnapshot(useAppStore.getState(), true)
    if (
      active?.host !== 'local' ||
      active.agent?.id !== bot.id ||
      active.agent.investmentSource?.fingerprint !== bot.investmentSource?.fingerprint
    ) {
      return
    }
    if (!valid) {
      setVerified({ scope, valid: false })
      return
    }
    const outcome = activateAndRevealWorkspaceWithOutcome(workspace, {
      executionHostId: 'local',
      navigationIntent: 'user-open',
      showWorkspaceList: true
    })
    if ('refused' in outcome) {
      if (!outcome.refused.failureNotified) {
        setVerified({ scope, valid: false })
      }
      return
    }
    const current = resolveInvestmentContextSnapshot(useAppStore.getState())
    if (current && workspaceKey(current) === workspaceKey(scope)) {
      onOpen()
      open?.()
    }
  }
  return <WorkspaceObjectTree scope={scope} linked onOpen={(open) => void openProject(open)} />
}
