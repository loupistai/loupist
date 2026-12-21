import { FolderKanban } from 'lucide-react'
import type { Bot } from '../../../../../shared/bot-types'
import type { BotUpdateParams } from '../../../../../shared/rpc-contract/bots-params'
import { privateBot } from '../../../../../shared/loupist/private-bot'
import { BotWorkspacePicker } from '@/components/investment/BotWorkspacePicker'
import { useTranslate } from '@/i18n/use-translate'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue
} from '@/components/ui/select'
import { BotProjectMark, useBotHostProjects } from '../BotProjectPicker'
import { SettingsInsetGroup, SettingsInsetRow } from './BotSettingsRows'

type BotProjectBindingGroupProps = {
  bot: Bot
  update: (updates: BotUpdateParams['updates']) => Promise<Bot | null>
}

const STANDALONE_VALUE = '__standalone__'

export function BotProjectBindingGroup({
  bot,
  update
}: BotProjectBindingGroupProps): React.JSX.Element {
  const t = useTranslate()
  const projects = useBotHostProjects(bot.hostId)
  const boundProject = projects.find((entry) => entry.id === bot.projectId) ?? null

  const handleProjectChange = (value: string): void => {
    if (value === STANDALONE_VALUE) {
      void update({ projectId: null, projectSecretGrants: [] })
      return
    }
    // Reset secret grants when switching projects so secrets never carry over implicitly.
    void update({ projectId: value, projectSecretGrants: [] })
  }

  return (
    <SettingsInsetGroup
      title={t('bots.settingsView.project', 'Project')}
      action={
        boundProject &&
        !bot.investmentSource &&
        privateBot(bot) &&
        window.api?.loupist?.botRules ? (
          <BotWorkspacePicker bot={bot} />
        ) : null
      }
    >
      <SettingsInsetRow
        icon={boundProject ? <BotProjectMark project={boundProject} /> : <FolderKanban />}
        title={t('bots.settingsView.boundProject', 'Bound project')}
        detail={t(
          'bots.settingsView.boundProjectDetail',
          'Optional. Leave unset to keep this bot as a standalone folder bot.'
        )}
        wrapDetail
        wrapEnd="select"
        end={
          <Select value={bot.projectId ?? STANDALONE_VALUE} onValueChange={handleProjectChange}>
            <SelectTrigger size="xs" className="max-w-40">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {bot.projectId && !boundProject ? (
                <SelectItem value={bot.projectId} disabled>
                  {t('components.integrations.statusUnavailable', 'Unavailable')}
                </SelectItem>
              ) : null}
              <SelectItem value={STANDALONE_VALUE}>
                {t('bots.settingsView.standaloneBot', 'None (standalone)')}
              </SelectItem>
              {projects.map((project) => (
                <SelectItem key={project.id} value={project.id} textValue={project.displayName}>
                  <span className="inline-flex items-center gap-2">
                    <BotProjectMark project={project} />
                    <span className="truncate">{project.displayName}</span>
                  </span>
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        }
      />
    </SettingsInsetGroup>
  )
}
