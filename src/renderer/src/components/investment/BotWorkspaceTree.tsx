import { RefreshCw } from 'lucide-react'
import { useEffect, useRef, useState } from 'react'
import { useMountedRef } from '@/hooks/useMountedRef'
import { useTranslate } from '@/i18n/use-translate'
import { activateAndRevealWorkspaceWithOutcome } from '@/lib/workspace/activation/worktree-activation'
import { useAppStore } from '@/store'
import type { Bot } from '../../../../shared/bot-types'
import { privateBot } from '../../../../shared/loupist/private-bot'
import { useProjectWorkspaceCount } from './investment-bot-project'
import { BotWorkspacePicker } from './BotWorkspacePicker'
import { Button } from '../ui/button'
import { resolveInvestmentContextSnapshot, useReferencedProject } from './investment-context'
import { workspaceKey } from './investment-state'
import { WorkspaceObjectTree } from './WorkspaceObjectTree'

type Props = { bot: Bot; onOpen: () => void }

export function BotWorkspaceTree({ bot, onOpen }: Props) {
  if (!privateBot(bot) || !window.api?.loupist?.botRules) {
    return null
  }
  return bot.investmentSource ? (
    <LinkedWorkspace bot={bot} workspace={bot.investmentSource.workspace} onOpen={onOpen} />
  ) : (
    <div className="mt-auto border-t border-worktree-sidebar-section-divider px-2 py-2">
      <BotWorkspacePicker bot={bot} />
    </div>
  )
}

async function linked(botId: string, workspace: string, selectedAt: number | undefined) {
  const view = await window.api?.loupist
    ?.botRules?.({ action: 'reference', botId })
    .catch(() => undefined)
  return view?.reference?.workspace === workspace && view.reference.selectedAt === selectedAt
}

function LinkedWorkspace({ bot, workspace, onOpen }: Props & { workspace: string }) {
  const t = useTranslate()
  const mounted = useMountedRef()
  const scope = useReferencedProject(workspace)
  const selectedAt = bot.investmentSource?.selectedAt
  const { id: botId, createdAt, projectId } = bot
  const workspaceCount = useProjectWorkspaceCount(projectId)
  const [canSwitch, setCanSwitch] = useState(false)
  useEffect(() => {
    const post = window.api.loupist?.botRules
    if (!projectId || !post) {
      return
    }
    let live = true
    void post({ action: 'source-list', botId, createdAt, selectedAt })
      .catch(() => undefined)
      .then((view) => {
        if (live) {
          setCanSwitch(view?.choices?.length !== 1 || !view.choices[0].selected)
        }
      })
    return () => {
      live = false
    }
  }, [botId, createdAt, projectId, selectedAt, workspaceCount])
  const scopeId =
    scope &&
    JSON.stringify([workspaceKey(scope), scope.chartDirectory, bot.createdAt, bot.projectId])
  const [verified, setVerified] = useState<{ scopeId: string | null; valid: boolean }>()
  const [retry, setRetry] = useState(0)
  const request = useRef(0)
  useEffect(() => {
    let live = true
    void linked(bot.id, workspace, selectedAt).then((ok) => {
      if (live) {
        setVerified({ scopeId, valid: ok })
      }
    })
    return () => {
      live = false
    }
  }, [bot.id, workspace, scopeId, selectedAt, retry])

  if (verified?.scopeId !== scopeId) {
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
        <BotWorkspacePicker bot={bot} />
      </div>
    )
  }

  const openProject = async (open?: () => void) => {
    const ticket = ++request.current
    const valid = await linked(bot.id, workspace, selectedAt)
    if (!mounted.current || ticket !== request.current) {
      return
    }
    const active = resolveInvestmentContextSnapshot(useAppStore.getState(), true)
    if (
      active?.host !== 'local' ||
      active.agent?.id !== bot.id ||
      active.agent.investmentSource?.selectedAt !== selectedAt ||
      active.agent.investmentSource?.fingerprint !== bot.investmentSource?.fingerprint
    ) {
      return
    }
    if (!valid) {
      setVerified({ scopeId, valid: false })
      return
    }
    const outcome = activateAndRevealWorkspaceWithOutcome(workspace, {
      executionHostId: 'local',
      navigationIntent: 'user-open',
      showWorkspaceList: true
    })
    if ('refused' in outcome) {
      if (!outcome.refused.failureNotified) {
        setVerified({ scopeId, valid: false })
      }
      return
    }
    const current = resolveInvestmentContextSnapshot(useAppStore.getState())
    if (current && workspaceKey(current) === workspaceKey(scope)) {
      onOpen()
      open?.()
    }
  }
  return (
    <WorkspaceObjectTree
      scope={scope}
      linked={{
        projectOnly: !!projectId && !canSwitch,
        picker:
          !projectId || canSwitch ? <BotWorkspacePicker bot={bot} compact={!!projectId} /> : null
      }}
      onOpen={(open) => void openProject(open)}
    />
  )
}
