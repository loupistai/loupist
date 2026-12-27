import { isHostedIntegrationMethod } from '../../../shared/app-lifecycle/identity/loupist-runtime-request'
import product from '../../../shared/app-lifecycle/identity/loupist-product.json'
import { hasSignalTrigger } from '../../../shared/automation-signals'
import type { Automation } from '../../../shared/automations/automation-definition'
import type { RpcContext } from '../../runtime/rpc/core'
import { InvalidArgumentError } from '../../runtime/rpc/core'
import type { LazyRpcMethodGroup } from '../../runtime/rpc/lazy-rpc-method-group'

export function wrapLoupistIntegrationRpcMethodGroups(
  groups: readonly LazyRpcMethodGroup[]
): LazyRpcMethodGroup[] {
  if (product.hostedServicesEnabled) {
    return [...groups]
  }
  return groups.map((group) => ({
    ...group,
    streamingNames: group.streamingNames?.filter((name) => !isHostedIntegrationMethod(name)),
    matches: (name) => !isHostedIntegrationMethod(name) && group.matches(name),
    load: async () => (await group.load()).filter(({ name }) => !isHostedIntegrationMethod(name))
  }))
}

async function requireAutomationOwner(context: RpcContext, botId: string) {
  if (!context.plugin && context.caller?.kind === 'desktop') {
    return
  }
  const { botAutomationEditGuard } = await import('../bot-market-read')
  const current = await botAutomationEditGuard(context, botId)
  const check = () => {
    if (!current()) {
      throw new InvalidArgumentError(
        'Change this schedule in Loupist or in a direct owner message to its bot.'
      )
    }
  }
  check()
  return check
}

export async function validateLoupistAutomationCreate(
  context: RpcContext,
  allowPortfolioDrafts: boolean | undefined,
  bot: { botId: string } | null | undefined
) {
  if (!allowPortfolioDrafts) {
    return
  }
  if (!bot) {
    throw new InvalidArgumentError('Choose a bot for portfolio drafts.')
  }
  return requireAutomationOwner(context, bot.botId)
}

export async function validateLoupistAutomationUpdate(
  context: RpcContext,
  current: Automation,
  updates: { allowPortfolioDrafts?: boolean; bot?: { botId: string } | null }
) {
  const restricted =
    hasSignalTrigger(current) || current.allowPortfolioDrafts || updates.allowPortfolioDrafts
  if (!restricted && !context.plugin) {
    return (latest: Automation) => {
      if (latest.allowPortfolioDrafts) {
        throw new Error('automation_changed')
      }
    }
  }
  if (restricted && !current.bot) {
    throw new InvalidArgumentError('Choose a bot for portfolio drafts.')
  }
  const original =
    restricted && current.bot && (await requireAutomationOwner(context, current.bot.botId))
  const moved =
    restricted && updates.bot && updates.bot.botId !== current.bot?.botId
      ? await requireAutomationOwner(context, updates.bot.botId)
      : undefined
  // An approval applies to the instructions and launch settings reviewed before the lookups.
  const { definitionHash } = await import('../../automations/run-history/run-identity')
  const expected = definitionHash(current)
  return (latest: Automation) => {
    if (context.plugin) {
      if (!context.plugin.assertActive) {
        throw new InvalidArgumentError('The plugin is no longer active.')
      }
      context.plugin.assertActive()
    }
    if (original) {
      original()
    }
    moved?.()
    if (definitionHash(latest) !== expected) {
      throw new Error('automation_changed')
    }
  }
}
