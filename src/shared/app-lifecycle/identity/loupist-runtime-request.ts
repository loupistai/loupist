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

// A paired host can expose methods omitted from this product's own dispatcher.
export function checkLoupistRuntimeRequest(method: string, params?: unknown): void {
  if (!product.hostedServicesEnabled && isHostedIntegrationMethod(method)) {
    throw new Error(`Hosted integrations are disabled in ${product.name}.`)
  }
  checkCompanionRequest(method, params)
}
