import type {
  AuthorizationServerMetadata,
  OAuthClientInformationMixed,
  OAuthClientMetadata,
  OAuthProtectedResourceMetadata
} from '@modelcontextprotocol/sdk/shared/auth.js'
import type { BotToolOAuthRecord } from '../bot-tool-credentials'
import { botToolOAuthPolicies, type BotToolOAuthPolicy } from '../bot-tool-extensions'
import { BotToolSignInError, ORCA_CLIENT_METADATA_URL, sameIssuer } from './bot-tool-oauth'
import type { BotToolAuthServer } from './bot-tool-oauth-discovery'
import { declaresNoScope, registrationCovers, withRegisteredScope } from './bot-tool-oauth-scope'
import type { OAuthFetch } from './secure-oauth-fetch'

export function publicClientPolicy(
  url: string,
  resource: OAuthProtectedResourceMetadata | undefined,
  metadata: AuthorizationServerMetadata
): BotToolOAuthPolicy | 'unsupported' | undefined {
  const policy = botToolOAuthPolicies.find((candidate) => candidate.url === url)
  if (!policy) {
    return !metadata.registration_endpoint ||
      botToolOAuthPolicies.some(
        (candidate) => candidate.issuer === metadata.issuer || candidate.url === resource?.resource
      )
      ? 'unsupported'
      : undefined
  }
  return resource?.resource === url &&
    resource.authorization_servers?.[0] === policy.issuer &&
    metadata.issuer === policy.issuer &&
    metadata.client_id_metadata_document_supported === true &&
    metadata.code_challenge_methods_supported?.includes('S256') &&
    metadata.response_types_supported.includes('code') &&
    metadata.token_endpoint_auth_methods_supported?.includes('none') &&
    (!metadata.grant_types_supported ||
      metadata.grant_types_supported.includes('authorization_code'))
    ? policy
    : 'unsupported'
}

export const BOT_TOOL_CALLBACK_PATH = '/callback'

/** What Loupist registers as: a public native client (RFC 8252) for one exact redirect. */
function clientMetadata(redirectUri: string, metadata: AuthorizationServerMetadata) {
  const methods = metadata.token_endpoint_auth_methods_supported
  const method = methods?.includes('none')
    ? 'none'
    : methods?.includes('client_secret_post') && !methods.includes('client_secret_basic')
      ? 'client_secret_post'
      : undefined
  return {
    client_name: 'Loupist',
    redirect_uris: [redirectUri],
    response_types: ['code'],
    ...(method ? { token_endpoint_auth_method: method } : {})
  } satisfies OAuthClientMetadata
}

/**
 * Registers Loupist for `scope`. After an OAuth error (e.g. `invalid_client_metadata`) it asks again
 * without `refresh_token`, where the server's list omits it, then without a scope.
 */
async function registerDynamicClient(
  server: BotToolAuthServer,
  redirectUri: string,
  scope: string | undefined,
  fetchFn: OAuthFetch
): Promise<OAuthClientInformationMixed> {
  const [{ registerClient }, { OAuthError }] = await Promise.all([
    import('@modelcontextprotocol/sdk/client/auth.js'),
    import('@modelcontextprotocol/sdk/server/auth/errors.js')
  ])
  const client = clientMetadata(redirectUri, server.metadata)
  // Some servers accept `refresh_token` without listing it, so both grants are asked for first.
  const grantSets = [['authorization_code', 'refresh_token']]
  if (server.metadata.grant_types_supported?.includes('refresh_token') === false) {
    grantSets.push(['authorization_code'])
  }
  for (const registeredScope of scope ? [scope, undefined] : [undefined]) {
    for (const grantTypes of grantSets) {
      try {
        const registered = await registerClient(server.issuer, {
          metadata: server.metadata,
          clientMetadata: { ...client, grant_types: grantTypes },
          scope: registeredScope,
          fetchFn
        })
        return withRegisteredScope(registered, registeredScope)
      } catch (error) {
        if (!(error instanceof OAuthError)) {
          throw new BotToolSignInError('unsupported')
        }
      }
    }
  }
  throw new BotToolSignInError('unsupported')
}

export async function resolveClient(
  server: BotToolAuthServer,
  redirectUri: string,
  scope: string | undefined,
  stored: BotToolOAuthRecord,
  fetchFn: OAuthFetch
): Promise<OAuthClientInformationMixed> {
  if (server.clientDocumentUrl) {
    // Only the loopback port may vary from the published redirect (RFC 8252).
    const port = URL.parse(redirectUri)?.port
    if (
      !port ||
      port === '0' ||
      redirectUri !== `http://127.0.0.1:${port}${BOT_TOOL_CALLBACK_PATH}`
    ) {
      throw new BotToolSignInError('unsupported')
    }
    return { client_id: server.clientDocumentUrl }
  }
  const declaresNone = declaresNoScope(server.metadata)
  const client =
    stored.client &&
    stored.client.client_id !== ORCA_CLIENT_METADATA_URL &&
    stored.issuer &&
    sameIssuer(stored.issuer, server.issuer) &&
    stored.redirectUri === redirectUri &&
    registrationCovers(stored.client, scope, declaresNone)
      ? stored.client
      : await registerDynamicClient(server, redirectUri, declaresNone ? undefined : scope, fetchFn)
  // Dynamic registration is untrusted, including any client ID it assigns us.
  if (
    URL.parse(client.client_id)?.href === ORCA_CLIENT_METADATA_URL ||
    botToolOAuthPolicies.some(
      (policy) => policy.clientDocumentUrl === URL.parse(client.client_id)?.href
    )
  ) {
    throw new BotToolSignInError('unsupported')
  }
  return client
}
