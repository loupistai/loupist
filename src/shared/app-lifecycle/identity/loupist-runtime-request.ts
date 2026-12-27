import product from './loupist-product.json'
import { checkCompanionRequest } from './loupist-mobile-companion'

const HOSTED_INTEGRATION_RPC_PREFIXES = [
  'connector.',
  'webhooks.',
  'bots.connect',
  'bots.composio.'
] as const

export function isHostedIntegrationMethod(name: string): boolean {
  return HOSTED_INTEGRATION_RPC_PREFIXES.some((prefix) => name.startsWith(prefix))
}

// Some connectors also have local setup and preview handlers. Keep those in the desktop registry.
const PAIRED_HOST_INTEGRATIONS = [
  'artifacts.',
  'orcaAccount.',
  'bots.access.',
  'bots.links.',
  'bots.slack.',
  'bots.github.',
  'bots.linear.',
  'bots.discord.',
  'bots.telegram.',
  'bots.lark.',
  'bots.imessage.',
  'bots.share.',
  'bots.teamShares.'
] as const

export function checkLoupistRuntimeRequest(method: string, params?: unknown): void {
  checkCompanionRequest(method, params)
  if (product.hostedServicesEnabled) {
    return
  }
  if (
    isHostedIntegrationMethod(method) ||
    PAIRED_HOST_INTEGRATIONS.some((prefix) => method.startsWith(prefix)) ||
    (method === 'bots.create' &&
      params &&
      typeof params === 'object' &&
      'fromShare' in params &&
      params.fromShare)
  ) {
    throw new Error(`Hosted integrations are disabled in ${product.name}.`)
  }
}
