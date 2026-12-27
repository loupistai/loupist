import { revokeBotProjectAccess, refreshBotProjectSkills } from '../../../bots/bot-project-changes'
// `bots.update`: the owner-only fields refused to anyone else, then the update and what follows it.
import { prepareBotAgentSetupUpdate } from '../../../bots/settings/bot-agent-setup-validation'
import { botUpdateChangeOriginOf } from '../callers/rpc-change-origin'
import type { BotHostUpdates, BotUpdateParams } from '../../../../shared/rpc-contract/bots-params'
import { ownerOnly, requireNonEventTurn } from './bots-caller-gates'
import { botShareScopedView } from '../../../bots/team-share/bot-share-scoped-view'
import { dropUnreadBotRequests } from './orchestration/messaging/bot-request-outcome'
import { releaseHeldBotMail } from '../../../bots/bot-paused-mail'
import { InvalidArgumentError, type RpcContext } from '../core'
import { botShareScopeOf } from '../../../bots/team-share/bot-share-chats'
import { syncBotHomePermission } from '../../../bots/bot-home-permission-sync'
import { linkBotOwnSkills } from '../../../bots/bot-own-skills'
import { botHomeFolder } from '../../../bots/bot-home'
import { syncBotLaunchOptions } from '../../../bots/bot-launch-sync'
import { normalizeBotProjectUpdate } from '../../../../shared/bots/bot-project-context'
import { sameBotAgentSetup } from '../../../../shared/bots/bot-agent-setup'
import type { Bot } from '../../../../shared/bot-types'
import { BOT_TELEGRAM_OFF } from '../../../../shared/connector-bot-telegram-contract'
import { telegramConnectorOn } from '../../../telegram/telegram-switch'

export async function updateBot(params: BotUpdateParams, context: RpcContext) {
  requireNonEventTurn(context)
  const u = params.updates
  const isTeammate = Boolean(botShareScopeOf(context))
  if (u.slackMirror !== undefined) {
    const refusal = 'Only the owner can change what posts to Slack'
    ownerOnly(context, refusal)
    if (isTeammate) {
      throw new InvalidArgumentError(refusal)
    }
  }
  if (u.telegramBots !== undefined && !telegramConnectorOn()) {
    throw new Error(BOT_TELEGRAM_OFF)
  }
  if (
    u.members !== undefined ||
    u.addMembers !== undefined ||
    u.removeMember !== undefined ||
    u.removeMembers !== undefined ||
    u.permissionMode !== undefined ||
    u.projectId !== undefined ||
    u.projectSecretGrants !== undefined
  ) {
    const refusal =
      'Only your owner changes who can ask you, your project or your permissions in Loupist.'
    ownerOnly(context, refusal)
    // A teammate's Orca may rename the shared agent, not change who reaches it or its permission.
    if (isTeammate) {
      throw new InvalidArgumentError(refusal)
    }
  }
  if (
    isTeammate &&
    (u.slack !== undefined ||
      u.slackApps !== undefined ||
      u.linear !== undefined ||
      u.linearWorkspaces !== undefined ||
      u.github !== undefined ||
      u.discordServers !== undefined ||
      u.telegramBots !== undefined ||
      u.larkApps !== undefined)
  ) {
    throw new InvalidArgumentError(
      'Only the owner can change connector bindings through bots.update.'
    )
  }
  const hasSetupMutation =
    u.setupEdit !== undefined || u.agent !== undefined || u.launch !== undefined
  const preparedSetup = hasSetupMutation
    ? await prepareBotAgentSetupUpdate(context.runtime, params.botId, u, context.caller)
    : null
  const { setupEdit: _setupEdit, ...rawPersistedUpdates } = params.updates
  const { sidebarOrder: _ignoredSidebarOrder, ...teammateSafeUpdates } = rawPersistedUpdates
  // Mixed versions: older teammate clients send sidebarOrder on drag; ignore it without failing the update.
  const persistedUpdates = isTeammate ? teammateSafeUpdates : rawPersistedUpdates
  const hasNonSetupFields = Object.keys(persistedUpdates).some(
    (key) => key !== 'agent' && key !== 'launch'
  )
  let projectChanged = false
  const prior: { setup: Pick<Bot, 'agent' | 'launch'> | null } = { setup: null }
  let bot = await context.runtime.bots.update(params.botId, (current) => {
    prior.setup = { agent: current.agent, ...(current.launch ? { launch: current.launch } : {}) }
    const setupFields = preparedSetup ? preparedSetup.resolve(current) : undefined
    if (
      (preparedSetup && setupFields === null && !hasNonSetupFields) ||
      (!preparedSetup && Object.keys(persistedUpdates).length === 0)
    ) {
      return null
    }
    const nextUpdates: BotHostUpdates = {
      ...persistedUpdates,
      ...setupFields
    }
    const normalized = normalizeBotProjectUpdate(current.projectId, nextUpdates)
    projectChanged =
      params.updates.projectId !== undefined && (current.projectId ?? null) !== normalized.projectId
    return normalized
  })
  if (projectChanged) {
    await revokeBotProjectAccess(context.runtime, bot)
  }
  if (u.projectId && bot.projectId === u.projectId && !bot.investmentSource) {
    const { initialBotSource } = await import('../../../loupist/bot-initial-source')
    bot = await initialBotSource(bot, context)
  }
  const launchChanged =
    prior.setup !== null &&
    (prior.setup.agent !== bot.agent ||
      !sameBotAgentSetup(prior.setup, {
        agent: bot.agent,
        ...(bot.launch ? { launch: bot.launch } : {})
      }))
  if (launchChanged && prior.setup) {
    const changedBy = botUpdateChangeOriginOf(context, params)
    await syncBotLaunchOptions(context.runtime, bot.id, bot, prior.setup, changedBy)
  }
  if (params.updates.permissionMode !== undefined) {
    await syncBotHomePermission(context.runtime, bot.id)
  }
  // A later project change may have landed while launch or permission settings were syncing.
  const relink =
    params.updates.skillProjects !== undefined || params.updates.projectId !== undefined
  if (relink) {
    await refreshBotProjectSkills(context.runtime, bot)
  }
  if (
    params.updates.agent !== undefined ||
    (prior.setup !== null && prior.setup.agent !== bot.agent)
  ) {
    void linkBotOwnSkills(botHomeFolder(bot), { agent: bot.agent }).catch(() => {})
  }
  if (params.updates.paused === true) {
    await dropUnreadBotRequests(context.runtime, bot.id, 'paused')
  } else if (params.updates.paused === false && !bot.paused) {
    // Every resume, not only a seen transition: a pause still being saved reads as unpaused here.
    releaseHeldBotMail(context.runtime, bot)
  }
  const { removeMember, removeMembers = [], addMembers = [] } = params.updates
  // Who can ask decides who may make this host run commands, so the device that changed it is kept on record.
  const removed = [...(removeMember ? [removeMember] : []), ...removeMembers]
  const changes = [
    ...removed.map((key) => ({ change: 'removed', key })),
    ...addMembers.map((member) => ({ change: 'added', key: member }))
  ]
  for (const { change, key } of changes) {
    console.info(`[bots] person ${change} ${change === 'added' ? 'to' : 'from'} Who can ask`, {
      botId: params.botId,
      source: key.source ?? 'slack',
      memberId: key.id,
      deviceId: context.pairedDeviceId ?? null
    })
  }
  // A teammate's copy, as their list has it: never the share list, and their own Home.
  return { bot: botShareScopedView(context)?.['bots.list']([bot])[0] ?? bot }
}
