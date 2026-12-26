import { ArrowLeftRight, Check, Link2 } from 'lucide-react'
import { useEffect, useState } from 'react'
import { useMountedRef } from '@/hooks/useMountedRef'
import { useTranslate } from '@/i18n/use-translate'
import type { Bot } from '../../../../shared/bot-types'
import type { BotRuleView } from '../../../../shared/loupist/bot-rules'
import { Button } from '../ui/button'
import { Command, CommandEmpty, CommandInput, CommandItem, CommandList } from '../ui/command'
import { LoadingSpinner } from '../ui/LoadingSpinner'
import { Popover, PopoverContent, PopoverTrigger } from '../ui/popover'
import { Tooltip, TooltipContent, TooltipTrigger } from '../ui/tooltip'

export function BotWorkspacePicker({ bot, compact = false }: { bot: Bot; compact?: boolean }) {
  const t = useTranslate()
  const [open, setOpen] = useState(false)
  const switching = !!bot.investmentSource
  const label = switching
    ? t('investment.tree.changeSource', 'Switch workspace')
    : bot.projectId
      ? t('investment.tree.linkWorkspace', 'Link workspace')
      : t('investment.tree.chooseSource', 'Link project')
  const Icon = switching ? ArrowLeftRight : Link2
  const trigger = (
    <PopoverTrigger asChild>
      <Button
        type="button"
        aria-label={label}
        size={compact ? 'icon-xs' : 'xs'}
        variant={compact ? 'ghost-muted-inset' : 'ghost-inset'}
        className={compact ? undefined : 'justify-start'}
      >
        <Icon className="size-3.5" />
        {!compact && <span className="truncate">{label}</span>}
      </Button>
    </PopoverTrigger>
  )
  return (
    <Popover open={open} onOpenChange={setOpen}>
      {compact ? (
        <Tooltip>
          <TooltipTrigger asChild>{trigger}</TooltipTrigger>
          <TooltipContent side="top" sideOffset={4}>
            {label}
          </TooltipContent>
        </Tooltip>
      ) : (
        trigger
      )}
      <PopoverContent tone="panel" align="start" className="w-72" aria-label={label}>
        <WorkspaceChoices bot={bot} close={() => setOpen(false)} />
      </PopoverContent>
    </Popover>
  )
}

function WorkspaceChoices({ bot, close }: { bot: Bot; close: () => void }) {
  const t = useTranslate()
  const mounted = useMountedRef()
  const [choices, setChoices] = useState<BotRuleView['choices']>()
  const [saving, setSaving] = useState<string>()
  const [failure, setFailure] = useState<'list' | 'save'>()
  const [retry, setRetry] = useState(0)
  const { id: botId, createdAt } = bot
  const selectedAt = bot.investmentSource?.selectedAt
  const post = window.api.loupist?.botRules
  useEffect(() => {
    if (!post) {
      return
    }
    let live = true
    void post({ action: 'source-list', botId, createdAt, selectedAt }).then(
      (view) => {
        if (live) {
          setChoices(view.choices ?? [])
        }
      },
      () => {
        if (live) {
          setFailure('list')
        }
      }
    )
    return () => {
      live = false
    }
  }, [post, botId, createdAt, selectedAt, retry])

  async function select(choice: string) {
    if (!post || saving) {
      return
    }
    setSaving(choice)
    try {
      await post({ action: 'source-set', botId, createdAt, selectedAt, choice })
      if (mounted.current) {
        close()
      }
    } catch {
      if (mounted.current) {
        setSaving(undefined)
        setFailure('save')
      }
    }
  }

  if (!post || failure) {
    return (
      <div className="space-y-2 p-3 text-xs">
        <p role="alert" className="text-destructive">
          {!post || failure === 'list'
            ? t('investment.tree.sourceUnavailable', 'Could not load project choices. Try again.')
            : t('investment.tree.sourceNotSaved', 'Could not save this link. Try again.')}
        </p>
        <Button
          type="button"
          variant="outline"
          size="xs"
          onClick={() => {
            setFailure(undefined)
            setChoices(undefined)
            setRetry((n) => n + 1)
          }}
        >
          {t('common.retry', 'Retry')}
        </Button>
      </div>
    )
  }

  const searchLabel = bot.projectId
    ? t('components.workspace.cleanup.browse.searchLabel', 'Search workspaces')
    : t('bots.new.searchProjects', 'Search projects…')
  return (
    <Command label={searchLabel}>
      <CommandInput variant="picker" placeholder={searchLabel} />
      <CommandList className="max-h-72">
        {choices ? (
          <CommandEmpty>
            {choices.length
              ? bot.projectId
                ? t('components.workspace.cleanup.browse.noWorkspaces', 'No workspaces found.')
                : t('bots.new.noProjectsMatch', 'No matching projects')
              : t('investment.tree.noSources', 'No local projects available.')}
          </CommandEmpty>
        ) : (
          <p role="status" className="px-2 py-3 text-xs text-muted-foreground">
            {t('investment.programs.loading', 'Loading…')}
          </p>
        )}
        {choices?.map((entry) => {
          const { project, workspace, choice } = entry
          const selected = entry.selected && (!!bot.projectId || !project)
          const projectOnly = !!project && entry.singleWorkspace
          return (
            <CommandItem
              key={choice}
              value={choice}
              keywords={projectOnly ? [project] : [project ?? '', workspace]}
              selection="palette"
              density="workspace"
              disabled={!!saving}
              data-current={selected || undefined}
              onSelect={() => (selected ? close() : void select(choice))}
            >
              <span className="min-w-0 flex-1 wrap-anywhere">
                {project && <bdi>{project}</bdi>}
                {!projectOnly && project !== workspace && (
                  <>
                    {project && ' › '}
                    <bdi>{workspace}</bdi>
                  </>
                )}
              </span>
              {saving === choice ? (
                <LoadingSpinner className="size-3.5" />
              ) : (
                selected && <Check className="size-3.5" />
              )}
            </CommandItem>
          )
        })}
      </CommandList>
      <p className="border-t border-border px-3 py-2 text-xs text-muted-foreground">
        {bot.projectId
          ? t(
              'investment.tree.switchHint',
              'This bot will use the selected workspace for chats and private runs.'
            )
          : t(
              'investment.tree.sourceHint',
              'Linking gives this bot access to the project context for chats and private runs.'
            )}
      </p>
    </Command>
  )
}
