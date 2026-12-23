import { denied } from './types'
import { currentOwnerTurn } from './orders'
import { mcpHostListFolder } from '../../mcp-servers/mcp-host-list-folder'
import { createHmac, randomBytes } from 'node:crypto'
import { BoundedMap } from '../../../shared/collections/bounded-map'
import { hasBrokerAccount } from '../../../shared/loupist/investment-fields'
import { INVESTMENT_APPS, type InvestmentApp } from '../../../shared/loupist/investment-apps'
import { MCP_HOST_LIST_RELAY_OWNER } from '../../bots/tool-relay/bot-tool-relay-grants'
import type { BotManagedToolProvider, ManagedChat } from '../../bots/bot-tool-extensions'

export type Connection = {
  app: InvestmentApp
  environment: 'live' | 'paper'
  orders: boolean
  url: string
  oauth: boolean
}

export function connection(
  app: InvestmentApp,
  environment: Connection['environment'],
  orders: boolean,
  alternate = false
): Connection {
  const remote = alternate ? app.alternate : app
  const url =
    remote?.url ??
    `https://${app.id}.investment.invalid/${environment}/${orders ? 'orders' : 'read'}`
  return { app, environment, orders, url, oauth: remote?.oauth === true }
}

// The entire address, including the access level, is bound to the sealed credential.
export const connections = new Map<string, Connection>()
for (const app of INVESTMENT_APPS) {
  const add = (c: Connection) => connections.set(c.url, c)
  add(connection(app, app.id === 'alpaca' ? 'paper' : 'live', false))
  if (app.alternate) {
    add(connection(app, 'live', false, true))
  }
  if (app.orders) {
    add(connection(app, 'live', true))
  }
  if (app.paper) {
    add(connection(app, 'paper', false))
    add(connection(app, 'paper', true))
  }
}

// The normal relay token is shared across a bot's chats. Only this launch can identify its turn.
const launches = new BoundedMap<
  string,
  { botId: string; sessionId: string | undefined; credentialId: string; probeUntil?: number }
>({ maxEntries: 4096 })
const projects = new BoundedMap<
  string,
  {
    credentialId: string
    agent: string
    workspaceKey: string | null | undefined
    chat?: ManagedChat
  }
>({ maxEntries: 4096 })
let privateAudience:
  | ((
      botId: string,
      session: string | undefined,
      calling: boolean,
      workspaceKey?: string | null
    ) => Promise<string | undefined>)
  | undefined
export function bindInvestmentAudience(check?: typeof privateAudience) {
  privateAudience = check
  launches.clear()
  projects.clear()
  secret = undefined
}
export async function eligibleInvestmentBot(botId: string) {
  const check = privateAudience
  return !!check && (await check(botId, undefined, false)) === botId && check === privateAudience
}

let secret: Buffer | undefined
export const investmentTools: BotManagedToolProvider = {
  provider: 'investment',
  hasAccount(url, fields) {
    const app = connections.get(url)?.app
    return app?.orders ? hasBrokerAccount(app, fields) : Object.keys(fields).length > 0
  },
  matches: (id) => /^investment_(link|profile)_[a-zA-Z0-9_-]{16}$/.test(id),
  acceptsLink(link, profile) {
    const source = connections.get(profile)
    const grant = connections.get(link)
    return Boolean(
      source &&
      grant &&
      (profile === link ||
        (grant.app.orders && grant.app === source.app && grant.environment === source.environment))
    )
  },
  linkedProfile(credential) {
    const id = credential.headers.profile
    return credential.source === 'investment' && /^investment_profile_[a-zA-Z0-9_-]{16}$/.test(id)
      ? { folder: mcpHostListFolder(), credentialId: id }
      : undefined
  },
  async addProfile(input, workspaces, signal) {
    return (await import('./setup')).registerProfile(input, workspaces, signal)
  },
  describeServer(url) {
    const c = connections.get(url)
    return c
      ? {
          provider: 'investment',
          id: c.app.id,
          readOnlyConfig: true,
          meta: {
            name: c.app.name,
            kind: c.app.kind,
            detail: c.app.url ?? c.app.docs,
            auth:
              c.app.auth === 'broker'
                ? 'broker'
                : c.oauth
                  ? 'oauth'
                  : c.app.alternate?.url === c.url
                    ? 'api-key'
                    : c.app.auth,
            orders: c.orders,
            environment: c.environment
          }
        }
      : undefined
  },
  async addFromRequest(home, input, desktop, signal) {
    return (await import('./setup')).addInvestmentApp(home, input, desktop, signal)
  },
  launchUrl(url, serverUrl, botId, sessionId, credentialId) {
    const c = connections.get(serverUrl)
    if (!c) {
      return url
    }
    const key = randomBytes(32).toString('base64url')
    launches.set(key, {
      botId,
      sessionId,
      credentialId,
      probeUntil: sessionId ? undefined : Date.now() + 120_000
    })
    const target = new URL(url)
    target.searchParams.set('launch', key)
    return target.href
  },
  async canInherit({ owner, sessionId }, workspaceKey) {
    const check = privateAudience
    return (
      !!check &&
      !!(await check(owner, sessionId, false, workspaceKey).catch(() => undefined)) &&
      check === privateAudience
    )
  },
  bridgeGrant(credentialId, agent, workspaceKey, chat) {
    const scope = { credentialId, agent, workspaceKey, chat }
    return createHmac('sha256', (secret ??= randomBytes(32)))
      .update(JSON.stringify(scope))
      .digest('base64url')
  },
  projectUrl(url, credentialId, agent, workspaceKey, chat) {
    const key = investmentTools.bridgeGrant(credentialId, agent, workspaceKey, chat)
    if (!projects.has(key)) {
      projects.set(key, { credentialId, agent, workspaceKey, chat })
    }
    const target = new URL(url)
    target.searchParams.set('project', key)
    return target.href
  },
  async handle(call) {
    const c = connections.get(call.answer.url)
    if (!c || (c.oauth ? !call.answer.bearer : !call.answer.managedFields)) {
      return denied('profile')
    }
    const params = new URLSearchParams(call.path.split('?')[1])
    const { serveInvestment } = await import('./server')
    const key = params.get(call.host ? 'project' : 'launch') ?? ''
    const scope = call.host ? projects.get(key) : undefined
    const entry = call.host ? undefined : launches.get(key)
    if (call.host) {
      if (
        !scope ||
        scope.credentialId !== call.credentialId ||
        (scope.chat?.owner ?? MCP_HOST_LIST_RELAY_OWNER) !== call.owner
      ) {
        return denied('expired')
      }
      if (scope.workspaceKey === undefined) {
        return serveInvestment(call, c, undefined, true)
      }
      const { mcpServersForLaunch } = await import('../../mcp-servers/mcp-host-list-launch')
      const list = await mcpServersForLaunch(scope.agent, { key: scope.workspaceKey })
      if (
        !list.servers.some(
          (s) => 'url' in s && s.credential === scope.credentialId && s.url === c.url
        )
      ) {
        return denied('workspace')
      }
      // A local terminal has no journal turn. Never offer it an order tool.
      if (!scope.chat) {
        return serveInvestment(call, c.orders ? { ...c, orders: false } : c)
      }
    } else if (!entry || entry.botId !== call.owner || entry.credentialId !== call.credentialId) {
      return denied('expired')
    }
    const check = privateAudience
    if (!check) {
      return denied('expired')
    }
    const session = scope?.chat?.sessionId ?? entry?.sessionId
    let calling: boolean
    try {
      const request = JSON.parse(call.body?.toString() ?? '{}')
      calling = request.method === 'tools/call'
    } catch {
      return new Response(null, { status: 400 })
    }
    const active = () =>
      check === privateAudience &&
      (scope ? projects.get(key) === scope : launches.get(key) === entry) &&
      (session || (entry?.probeUntil && Date.now() < entry.probeUntil))
    const allowed = () =>
      active() && (session || !calling)
        ? check(call.owner, session, calling, scope?.workspaceKey).catch(() => undefined)
        : undefined
    const turn = await allowed()
    if (!turn || !active()) {
      return denied(active() ? 'audience' : 'expired')
    }
    const ownerStillActing = async () =>
      !!session &&
      (await allowed()) === turn &&
      (await currentOwnerTurn(session)) === turn &&
      !!active()
    const result = await serveInvestment(call, c, ownerStillActing, !session)
    return (await allowed()) === turn && active()
      ? result
      : denied(active() ? 'audience' : 'expired')
  }
}
