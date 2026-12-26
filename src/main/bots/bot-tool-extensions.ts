import type { InvestmentDenial } from '../loupist/investment-apps/types'
import type { InvestmentProblem } from '../../shared/loupist/investment-problems'
import { MCP_BRIDGE_ENV } from '../../shared/agent-session/lifecycle/launch/agent-session-caller-env'
import type { TerminalMcpLaunchInput } from '../mcp-servers/terminal/terminal-mcp-launch'
import type { McpHostListRead } from '../mcp-servers/mcp-host-list-launch'
import { MCP_FILE_AGENTS, mcpServerWorkspaceKeyOf } from '../../shared/mcp-servers/mcp-servers'
import type { IncomingMessage } from 'node:http'
import type { AuthorizationServerMetadata } from '@modelcontextprotocol/sdk/shared/auth.js'
import { binanceOAuthPolicy } from '../loupist/investment-apps/oauth'
import type { McpServer, McpServerWorkspaces } from '../../shared/mcp-servers/mcp-servers'
import { botToolSignInStatusOf } from './tool-oauth/bot-tool-oauth-tokens'
import type { BotToolCredentialsReader, BotToolCredential } from './bot-tool-credentials'
import { readBotToolCredentialsReader } from './bot-tool-credentials-async'
import type { BotToolOAuthKey } from './tool-oauth/bot-tool-oauth'
import type { BotOwnTool, BotToolServer } from '../../shared/bot-tools'
import type { ManagedBotToolInput } from '../../shared/rpc-contract/bots-tools-params'
import type { BotToolsHome } from './bot-tools-home'
import type { ReadyAnswer } from './tool-relay/bot-tool-relay-upstream'
import { investmentTools } from '../loupist/investment-apps'
export { resolveManagedToolCredential } from './bot-tool-relay-extensions'

export type ManagedResponse = Response & {
  managedProblem?: InvestmentProblem
  managedCall?: boolean
  managedDenial?: InvestmentDenial
}

export type ManagedToolCall = {
  owner: string
  host: boolean
  credentialId: string
  path: string
  method: string
  body?: Buffer
  signal: AbortSignal
  answer: ReadyAnswer
}
export type ManagedChat = { owner: string; sessionId: string }
export type BotManagedToolProvider = {
  provider: string
  hasAccount: (url: string, fields: Record<string, string>) => boolean
  matches: (credentialId: string) => boolean
  acceptsLink: (link: string, profile: string) => boolean
  linkedProfile: (credential: BotToolCredential) => BotToolOAuthKey | undefined
  addProfile: (
    input: ManagedBotToolInput,
    workspaces?: McpServerWorkspaces,
    signal?: AbortSignal
  ) => Promise<McpServer>
  describeServer: (url: string, credential?: string) => BotOwnTool['managed']
  addFromRequest: (
    home: BotToolsHome,
    input: ManagedBotToolInput,
    desktop: boolean,
    signal?: AbortSignal
  ) => Promise<BotOwnTool>
  launchUrl: (
    url: string,
    serverUrl: string,
    botId: string,
    sessionId: string | undefined,
    credentialId: string
  ) => string
  canInherit: (chat: ManagedChat, workspaceKey: string | null) => Promise<boolean>
  bridgeGrant: (
    credentialId: string,
    agent: string,
    workspaceKey: string | null | undefined,
    chat?: ManagedChat
  ) => string
  projectUrl: (
    url: string,
    credentialId: string,
    agent: string,
    workspaceKey: string | null | undefined,
    chat?: ManagedChat
  ) => string
  handle: (call: ManagedToolCall) => Promise<ManagedResponse>
}

export function sendManagedRequest(
  provider: BotManagedToolProvider,
  req: IncomingMessage,
  call: Omit<ManagedToolCall, 'path' | 'method'>
) {
  return provider.handle({ ...call, path: req.url ?? '', method: req.method ?? '' })
}

const providers: readonly BotManagedToolProvider[] = [investmentTools]
export function managedToolProvider(id: string) {
  return providers.find((provider) => provider.matches(id))
}

// A CLI bridge can choose --workspace. Bind it to what this launch actually received.
export function managedBridgeEnv(
  servers: readonly BotToolServer[],
  agent: string,
  workspaceKey: string | null | undefined,
  wsl = false,
  chat?: ManagedChat
): Record<string, string> {
  if (workspaceKey === undefined || (!wsl && !MCP_FILE_AGENTS.some((a) => a === agent))) {
    return {}
  }
  const keys = servers.flatMap((server) => {
    const id = 'url' in server && server.credential
    const provider = id && managedToolProvider(id)
    return provider ? [provider.bridgeGrant(id, agent, workspaceKey, chat)] : []
  })
  return keys.length ? { [MCP_BRIDGE_ENV]: keys.join('.') } : {}
}

export async function fileAgentBridge(
  input: TerminalMcpLaunchInput,
  deps: { hostFolder?: string; hostListRead?: McpHostListRead }
) {
  const agent = MCP_FILE_AGENTS.find((name) => name === input.launchAgent)
  if (!agent || !input.isFreshLaunch || input.connectionId || input.wsl || !input.command) {
    return
  }
  const folder =
    deps.hostFolder ?? (await import('../mcp-servers/mcp-host-list-folder')).mcpHostListFolder()
  const { agentFilesOf } = await import('../mcp-servers/mcp-host-list')
  const key = input.worktreeId ? mcpServerWorkspaceKeyOf(input.worktreeId) : null
  const { mcpServerEntriesForLaunch } = await import('../mcp-servers/mcp-host-list-launch')
  const { entries } = await mcpServerEntriesForLaunch(
    agent,
    { key },
    folder,
    deps.hostListRead,
    (file) => agentFilesOf(file)[agent]
  )
  const grants = managedBridgeEnv(
    entries.map((e) => e.server),
    agent,
    key
  )[MCP_BRIDGE_ENV]
  if (grants) {
    input.env[MCP_BRIDGE_ENV] = grants
    const at = input.envToDelete.indexOf(MCP_BRIDGE_ENV)
    if (at !== -1) {
      input.envToDelete.splice(at, 1)
    }
  }
}

export function managedTool(server: BotToolServer) {
  return 'url' in server && server.credential
    ? managedToolProvider(server.credential)?.describeServer(server.url, server.credential)
    : undefined
}

export function addManagedProfile(
  input: ManagedBotToolInput,
  workspaces?: McpServerWorkspaces,
  signal?: AbortSignal
) {
  const provider = providers.find((p) => p.provider === input.provider)
  if (!provider) {
    throw new Error('Unknown app.')
  }
  return provider.addProfile(input, workspaces, signal)
}

export function addManagedTool(
  home: BotToolsHome,
  input: ManagedBotToolInput,
  desktop: boolean,
  signal?: AbortSignal
) {
  const provider = providers.find((p) => p.provider === input.provider)
  if (!provider) {
    throw new Error('Unknown app.')
  }
  return provider.addFromRequest(home, input, desktop, signal)
}

export type BotToolOAuthPolicy = {
  url: string
  issuer: string
  clientDocumentUrl: string
  suppressAdvertisedScopes: boolean
  trustedIssuerEndpoints(metadata: AuthorizationServerMetadata): boolean
}

export const botToolOAuthPolicies: readonly BotToolOAuthPolicy[] = [binanceOAuthPolicy]

export async function readManagedProfiles(
  servers: readonly BotToolServer[],
  reader: BotToolCredentialsReader
) {
  const folders = new Set<string>()
  for (const server of servers) {
    if (!('url' in server) || !server.credential) {
      continue
    }
    const provider = managedToolProvider(server.credential)
    const grant = provider && reader.credential(server.credential)
    const linked = grant && provider.linkedProfile(grant)
    if (linked) {
      folders.add(linked.folder)
    }
  }
  const profiles = new Map<string, BotToolCredentialsReader>()
  for (const folder of folders) {
    profiles.set(folder, await readBotToolCredentialsReader(folder))
  }
  return profiles
}

export function managedOwnTool(
  server: BotToolServer,
  reader: BotToolCredentialsReader,
  profiles?: ReadonlyMap<string, BotToolCredentialsReader>
): BotOwnTool | undefined {
  const credential = 'url' in server ? server.credential : undefined
  const managed = managedTool(server)
  if (managed && credential && 'url' in server) {
    const grant = reader.credential(credential)
    const linked = grant && managedToolProvider(credential)?.linkedProfile(grant)
    const profile = linked ? profiles?.get(linked.folder) : reader
    const id = linked?.credentialId ?? credential
    const oauth = profile?.oauth(id) ?? null
    const fields = profile?.credential(id)
    const signIn = botToolSignInStatusOf(oauth)
    const missing =
      (grant ?? oauth)?.url !== server.url ||
      (!oauth && !fields) ||
      (linked &&
        !managedToolProvider(credential)?.acceptsLink(server.url, (fields ?? oauth)?.url ?? ''))
    const account = Boolean(
      fields && managedToolProvider(credential)?.hasAccount(server.url, fields.headers)
    )
    return {
      name: server.name,
      detail: String(managed.meta?.detail ?? server.url),
      remote: false,
      managed: { ...managed, meta: { ...managed.meta, account } },
      ...(signIn ? { signIn } : {}),
      ...(missing ? { keyMissing: true } : {})
    }
  }

  return undefined
}
export function managedProfileView(tool: BotOwnTool): Pick<McpServer, 'plugin' | 'managed'> {
  const managed = tool.managed
  return managed
    ? { managed, plugin: { key: managed.provider, name: String(managed.meta?.name ?? tool.name) } }
    : {}
}

export function isBlockedUnmanagedOAuthPolicy(
  provider: BotManagedToolProvider | undefined,
  signIn: {
    url: string
    record: { resource?: string; issuer?: string | null; client?: { client_id?: string } }
  }
): boolean {
  if (provider) {
    return false
  }
  return botToolOAuthPolicies.some(
    (p) =>
      URL.parse(p.url)?.href === URL.parse(signIn.url)?.href ||
      URL.parse(p.url)?.href === URL.parse(signIn.record.resource ?? '')?.href ||
      URL.parse(p.issuer)?.href === URL.parse(signIn.record.issuer ?? '')?.href ||
      URL.parse(p.clientDocumentUrl)?.href ===
        URL.parse(signIn.record.client?.client_id ?? '')?.href
  )
}
