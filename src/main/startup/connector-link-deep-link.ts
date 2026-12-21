// loupist://<linear|github>/link?t=<result>: a connect trip's "Open Loupist", read in main. Kept out of
// src/shared because it checks the result against the cloud contract, which the CLI build cannot reach.
import { CONNECTOR_CONNECT_CODE_PATTERN } from '../../../cloud/packages/connector-contract/src/connect-messages'
import { parseConnectorLinkUrl, type ConnectorLinkDeepLink } from '../../shared/bot-deep-link'

export function parseConnectorLinkDeepLink(value: string): ConnectorLinkDeepLink | null {
  const link = parseConnectorLinkUrl(value)
  return link && CONNECTOR_CONNECT_CODE_PATTERN.test(link.token) ? link : null
}

export function formatConnectorLinkDeepLink({ source, token }: ConnectorLinkDeepLink): string {
  return `loupist://${source}/link?t=${encodeURIComponent(token)}`
}
