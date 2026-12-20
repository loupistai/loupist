// @protected-copy scope=file
import { BookOpen } from 'lucide-react'
import { useEffect, useId, useState } from 'react'
import { useTranslate } from '@/i18n/use-translate'
import type { Bot } from '../../../../shared/bot-types'
import { privateInvestmentBot } from '../../../../shared/loupist/private-bot'
import type { NativeChatKnowledgeToggleControl } from '../native-chat/composer/controls/use-native-chat-knowledge-toggle'
import { Button } from '../ui/button'
import { Popover, PopoverContent, PopoverTrigger } from '../ui/popover'
import { Switch } from '../ui/switch'
import { Tooltip, TooltipContent, TooltipTrigger } from '../ui/tooltip'
import {
  useWorkspaceKnowledgeSettings,
  WorkspaceKnowledgeSwitch
} from './ChatKnowledgeSettingsControl'
import { useReferencedProject } from './investment-context'
import { workspaceKey } from './investment-state'
import { WorldQueue } from './world-processor/WorldQueue'

type Props = { bot: Bot; control: NativeChatKnowledgeToggleControl }

export default function BotChatKnowledge({ bot, control }: Props) {
  const source = bot.investmentSource
  const scope = useReferencedProject(source?.workspace ?? '')
  if (!source || !scope || !privateInvestmentBot(bot)) {
    return null
  }
  const key = JSON.stringify([
    workspaceKey(scope),
    scope.chartDirectory,
    bot.id,
    bot.createdAt,
    bot.projectId,
    bot.chatSessionId,
    source.fingerprint,
    source.selectedAt
  ])
  return <LinkedWorkspace key={key} botId={bot.id} source={source} control={control} />
}

function LinkedWorkspace({
  botId,
  source: { workspace, selectedAt },
  control
}: {
  botId: string
  source: NonNullable<Bot['investmentSource']>
  control: NativeChatKnowledgeToggleControl
}) {
  const [name, setName] = useState<string>()
  useEffect(() => {
    const api = window.api?.loupist
    if (!api?.botRules) {
      return
    }
    let latest: symbol | undefined
    const refresh = async () => {
      const ticket = Symbol()
      latest = ticket
      const view = await api.botRules?.({ action: 'reference', botId }).catch(() => undefined)
      const ref = view?.reference
      if (ticket === latest) {
        setName(
          ref?.workspace === workspace && ref.selectedAt === selectedAt ? ref.name : undefined
        )
      }
    }
    void refresh()
    const stop = api.subscribe((notice) => {
      if (notice.workspace === workspace && notice.domain === 'knowledge' && notice.revoked) {
        setName(undefined)
        void refresh()
      }
    })
    return () => {
      latest = undefined
      stop()
    }
  }, [botId, workspace, selectedAt])

  return name ? <Controls workspace={workspace} name={name} control={control} /> : null
}

function Controls({
  workspace,
  name,
  control
}: {
  workspace: string
  name: string
  control: NativeChatKnowledgeToggleControl
}) {
  const t = useTranslate()
  const chatId = useId()
  const [queueOpen, setQueueOpen] = useState(false)
  const settings = useWorkspaceKnowledgeSettings(workspace)
  if (!settings.state) {
    return null
  }
  const enabled = control.enabled && settings.state.workspaceDefault
  const label = enabled
    ? t('investment.botKnowledge.on', 'Knowledge on')
    : t('investment.botKnowledge.off', 'Knowledge off')
  const heading = t('investment.botKnowledge.workspace', 'Settings · {{name}}', { name })
  return (
    <div className="inline-flex items-center gap-0.5">
      <Popover>
        <Tooltip>
          <TooltipTrigger asChild>
            <PopoverTrigger asChild>
              <Button
                type="button"
                variant={enabled ? 'secondary' : 'ghost-muted'}
                size="xs"
                aria-label={label}
                data-composer-knowledge={enabled ? 'on' : 'off'}
              >
                <BookOpen aria-hidden className="size-3.5 shrink-0" />
                <span data-composer-label className="truncate">
                  {label}
                </span>
              </Button>
            </PopoverTrigger>
          </TooltipTrigger>
          <TooltipContent side="top" sideOffset={4}>
            {label} · <bdi>{name}</bdi>
          </TooltipContent>
        </Tooltip>
        <PopoverContent
          tone="panel"
          side="top"
          align="start"
          aria-label={label}
          className="w-[min(20rem,var(--radix-popover-content-available-width))]"
        >
          <div className="scrollbar-sleek max-h-[var(--radix-popover-content-available-height)] space-y-3 overflow-y-auto p-3 text-xs">
            <div className="flex items-center justify-between gap-3">
              <label htmlFor={chatId} className="cursor-pointer font-medium">
                {t('investment.botKnowledge.thisChat', 'Use Knowledge in this chat')}
              </label>
              <Switch
                id={chatId}
                size="compact"
                checked={control.enabled}
                disabled={control.busy}
                onCheckedChange={control.toggle}
              />
            </div>
            <section className="space-y-2 border-t border-border pt-3">
              <h3 dir="auto" className="font-medium wrap-anywhere">
                {heading}
              </h3>
              <WorkspaceKnowledgeSwitch {...settings} linked />
            </section>
          </div>
        </PopoverContent>
      </Popover>
      {enabled && !control.busy && (
        <WorldQueue readOnly workspace={workspace} open={queueOpen} onOpenChange={setQueueOpen} />
      )}
    </div>
  )
}
