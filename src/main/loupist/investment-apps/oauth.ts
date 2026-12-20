import { BINANCE_MCP_URL } from '../../../shared/loupist/binance-mcp'
import type { BotToolOAuthPolicy } from '../../bots/bot-tool-extensions'

const issuer = 'https://agent.binance.com'
const accounts = 'https://accounts.binance.com'

function binanceHost(endpoint: unknown): boolean {
  const host = typeof endpoint === 'string' && URL.parse(endpoint)?.hostname.replace(/\.+$/, '')
  return host === 'agent.binance.com' || host === 'accounts.binance.com'
}

export const binanceOAuthPolicy: BotToolOAuthPolicy = {
  url: BINANCE_MCP_URL,
  issuer,
  clientDocumentUrl: 'https://loupist.com/oauth/loupist-desktop.json',
  suppressAdvertisedScopes: true,
  trustedIssuerEndpoints(metadata) {
    const revocation = 'revocation_endpoint' in metadata ? metadata.revocation_endpoint : undefined
    if (metadata.issuer !== issuer) {
      // An unrelated issuer must never send the user to Binance and collect the code elsewhere.
      return ![
        metadata.issuer,
        metadata.authorization_endpoint,
        metadata.token_endpoint,
        metadata.registration_endpoint,
        revocation
      ].some(binanceHost)
    }
    const revoke = typeof revocation === 'string' ? URL.parse(revocation) : null
    return (
      metadata.authorization_endpoint === `${accounts}/agentic-oauth/authorize` &&
      metadata.token_endpoint === `${accounts}/oauth-agentic/token` &&
      (revocation === undefined ||
        (revoke?.origin === accounts &&
          revoke.protocol === 'https:' &&
          !revoke.username &&
          !revoke.password))
    )
  }
}
