import type { Bot } from '../../shared/bot-types'
import type { OrcaRuntimeService } from '../runtime/orca-runtime'
import { botHomeFolder } from './bot-home'
import { relinkBotSkills } from './bot-skill-projects'
import {
  getBotProjectDisabledSkills,
  mergeBotEffectiveSkillRepoIds
} from './bot-project-runtime-env'
import { advanceBotToolsEpoch } from './bot-tools-revision'
import { botToolRelay } from './tool-relay/bot-tool-relay'

export async function revokeBotProjectAccess(runtime: OrcaRuntimeService, bot: Bot) {
  // Revoke the previous project’s access before any asynchronous setup for the new one.
  const home = botHomeFolder(bot)
  advanceBotToolsEpoch(home)
  await botToolRelay.revokeHostMcp(bot.id, home)
  runtime.notifyMcpServersChanged()
}

export async function refreshBotProjectSkills(runtime: OrcaRuntimeService, bot: Bot) {
  const current = runtime.bots.list().find((entry) => entry.id === bot.id)
  if (current) {
    const repos = runtime.listRepos()
    const projectStore = {
      getRepos: () => repos,
      getRepo: (repoId: string) => repos.find((entry) => entry.id === repoId),
      getProjects: () => runtime.listProjects(),
      getProjectHostSetups: () => runtime.listVisibleProjectHostSetups()
    }
    const skillProjects = mergeBotEffectiveSkillRepoIds(current, projectStore)
    const disabledSkills = getBotProjectDisabledSkills(current, projectStore)
    await relinkBotSkills({ ...current, skillProjects }, repos, disabledSkills)
  }
}
