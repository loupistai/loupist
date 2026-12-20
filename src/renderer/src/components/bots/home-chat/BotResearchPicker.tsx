import { ChevronDown, FolderOpen } from 'lucide-react'
import { useState } from 'react'
import { toast } from 'sonner'
import { useTranslate } from '@/i18n/use-translate'
import { updateBot } from '@/lib/bot-catalog'
import type { Bot } from '../../../../../shared/bot-types'
import { useResearchWorkspaces } from '../../investment/use-research-workspaces'
import { Button } from '../../ui/button'
import {
  DropdownMenu,
  DropdownMenuTrigger,
  DropdownMenuContent,
  DropdownMenuLabel,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator
} from '../../ui/dropdown-menu'

export function BotResearchPicker({ bot }: { bot: Bot }) {
  const t = useTranslate()
  const [saving, setSaving] = useState(false)
  const assigned = bot.researchWorkspace
  const spaces = useResearchWorkspaces(assigned?.id).filter(
    (space) => space.readable && (!bot.projectId || bot.projectId === space.projectId)
  )
  const current =
    assigned &&
    spaces.find((space) => space.id === assigned.id && space.instance === assigned.instance)
  const auto = t('investment.sidebar.auto', 'Automatic')
  const label = assigned
    ? (current?.name ?? t('investment.sidebar.unavailable', 'Workspace unavailable'))
    : spaces.length === 1
      ? t('investment.sidebar.autoOne', 'Auto · {{name}}', { name: spaces[0].name })
      : auto
  const title = t('investment.sidebar.assignment', 'Watchlist and charts · {{name}}', {
    name: current?.detail ? `${label} · ${current.detail}` : label
  })

  const assign = async (id: string) => {
    const space = spaces.find((item) => item.id === id)
    if (saving || (id && !space)) {
      return
    }
    setSaving(true)
    try {
      await updateBot(bot, {
        researchWorkspace: space ? { id: space.id, instance: space.instance } : null
      })
    } catch {
      toast.error(
        t('investment.sidebar.saveError', 'Could not save the research workspace. Try again.')
      )
    }
    setSaving(false)
  }

  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button
          variant="ghost-muted-disclosure"
          size="xs"
          aria-label={title}
          title={title}
          disabled={saving}
          className="min-w-0 max-w-[50%]"
        >
          <FolderOpen className="size-3.5 shrink-0" />
          <span className="truncate">{label}</span>
          <ChevronDown className="size-3 shrink-0" />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="w-64">
        <DropdownMenuLabel>
          {t('investment.sidebar.coverage', 'Watchlist and charts')}
        </DropdownMenuLabel>
        <div className="px-2 pb-2 text-xs text-muted-foreground">
          {t(
            'investment.sidebar.coverageHint',
            'Choose what this bot reads in private chats and private automations. Switching workspaces won’t change this choice.'
          )}
        </div>
        <DropdownMenuSeparator />
        <DropdownMenuRadioGroup
          value={assigned ? current?.id : ''}
          onValueChange={(id) => void assign(id)}
        >
          <DropdownMenuRadioItem value="">{auto}</DropdownMenuRadioItem>
          {spaces.map((space) => (
            <DropdownMenuRadioItem key={space.id} value={space.id}>
              <span className="min-w-0 break-words">
                {space.name}
                {space.detail && (
                  <span className="block break-all text-xs text-muted-foreground">
                    {space.detail}
                  </span>
                )}
              </span>
            </DropdownMenuRadioItem>
          ))}
        </DropdownMenuRadioGroup>
        {!spaces.length && (
          <div className="px-2 py-1 text-xs text-muted-foreground">
            {t('investment.sidebar.noSpace', 'No eligible local workspace')}
          </div>
        )}
      </DropdownMenuContent>
    </DropdownMenu>
  )
}
