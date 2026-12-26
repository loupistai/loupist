import product from '../../../shared/app-lifecycle/identity/loupist-product.json'
import { hasSignalTrigger } from '../../../shared/automation-signals'
import type { Automation } from '../../../shared/automations/automation-definition'
import type { RpcContext } from '../../runtime/rpc/core'
import { InvalidArgumentError } from '../../runtime/rpc/core'
import type { LazyRpcMethodGroup } from '../../runtime/rpc/lazy-rpc-method-group'

const HOSTED_INTEGRATION_RPC_PREFIXES = [
  'connector.',
  'webhooks.',
  'bots.connect',
  'bots.composio.'
] as const

function isHostedMethod(name: string): boolean {
  return HOSTED_INTEGRATION_RPC_PREFIXES.some((prefix) => name.startsWith(prefix))
}

export function wrapLoupistIntegrationRpcMethodGroups(
  groups: readonly LazyRpcMethodGroup[]
): LazyRpcMethodGroup[] {
  if (product.hostedServicesEnabled) {
    return [...groups]
  }
  return groups.map((group) => ({
    ...group,
    streamingNames: group.streamingNames?.filter((name) => !isHostedMethod(name)),
    matches: (name) => !isHostedMethod(name) && group.matches(name),
    load: async () => (await group.load()).filter(({ name }) => !isHostedMethod(name))
  }))
}

async function requireAutomationOwner(context: RpcContext, botId: string): Promise<void> {
  if (!context.plugin && context.caller?.kind === 'desktop') {
    return
  }
  const { canEditBotAutomation } = await import('../bot-market-read')
  if (!(await canEditBotAutomation(context, botId))) {
    throw new InvalidArgumentError(
      'Change this schedule in Loupist or in a direct owner message to its bot.'
    )
  }
}

export async function validateLoupistAutomationCreate(
  context: RpcContext,
  allowPortfolioDrafts: boolean | undefined,
  bot: { botId: string } | null | undefined
): Promise<void> {
  if (!allowPortfolioDrafts) {
    return
  }
  if (!bot) {
    throw new InvalidArgumentError('Choose a bot for portfolio drafts.')
  }
  await requireAutomationOwner(context, bot.botId)
}

export async function validateLoupistAutomationUpdate(
  context: RpcContext,
  current: Automation,
  updates: { allowPortfolioDrafts?: boolean; bot?: { botId: string } | null }
): Promise<void> {
  if (
    !hasSignalTrigger(current) &&
    !current.allowPortfolioDrafts &&
    !updates.allowPortfolioDrafts
  ) {
    return
  }
  if (!current.bot) {
    throw new InvalidArgumentError('Choose a bot for portfolio drafts.')
  }
  await requireAutomationOwner(context, current.bot.botId)
  if (updates.bot && updates.bot.botId !== current.bot.botId) {
    await requireAutomationOwner(context, updates.bot.botId)
  }
}
