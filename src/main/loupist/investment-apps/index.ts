import { mcpHostListFolder } from '../../mcp-servers/mcp-host-list-folder'
import { createHmac, randomBytes } from 'node:crypto'
import { BoundedMap } from '../../../shared/collections/bounded-map'
import { INVESTMENT_APPS, type InvestmentApp } from '../../../shared/loupist/investment-apps'
import type { BotManagedToolProvider } from '../../bots/bot-tool-extensions'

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
  { credentialId: string; agent: string; workspaceKey: string | null | undefined }
>({ maxEntries: 4096 })
let privateAudience:
  | ((botId: string, session: string | undefined, calling: boolean) => Promise<string | undefined>)
  | undefined
export function bindInvestmentAudience(check?: typeof privateAudience) {
  privateAudience = check
  launches.clear()
  projects.clear()
}
let secret: Buffer | undefined
export const investmentTools: BotManagedToolProvider = {
  provider: 'investment',
  matches: (id) => /^investment_(link|profile)_[a-zA-Z0-9_-]{16}$/.test(id),
  acceptsLink(link, profile) {
    const source = connections.get(profile)
    const grant = connections.get(link)
    return Boolean(
      source &&
      grant &&
      !source.orders &&
      (profile === link ||
        (grant.orders && grant.app === source.app && grant.environment === source.environment))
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
  bridgeGrant(credentialId, agent, workspaceKey) {
    const scope = { credentialId, agent, workspaceKey }
    return createHmac('sha256', (secret ??= randomBytes(32)))
      .update(JSON.stringify(scope))
      .digest('base64url')
  },
  projectUrl(url, credentialId, agent, workspaceKey) {
    const key = investmentTools.bridgeGrant(credentialId, agent, workspaceKey)
    projects.set(key, { credentialId, agent, workspaceKey })
    const target = new URL(url)
    target.searchParams.set('project', key)
    return target.href
  },
  async handle(call) {
    const c = connections.get(call.answer.url)
    if (!c || (c.oauth ? !call.answer.bearer : !call.answer.managedFields)) {
      return new Response(null, { status: 403 })
    }
    const params = new URLSearchParams(call.path.split('?')[1])
    if (call.host) {
      const scope = projects.get(params.get('project') ?? '')
      if (!scope || scope.credentialId !== call.credentialId || c.orders) {
        return new Response(null, { status: 403 })
      }
      if (scope.workspaceKey === undefined) {
        // Settings probes have no project. Never dispatch tool calls with a probe token.
        return (await import('./server')).serveInvestment(call, c, undefined, true)
      }
      const { mcpServersForLaunch } = await import('../../mcp-servers/mcp-host-list-launch')
      const list = await mcpServersForLaunch(scope.agent, { key: scope.workspaceKey })
      if (
        !list.servers.some(
          (s) => 'url' in s && s.credential === scope.credentialId && s.url === c.url
        )
      ) {
        return new Response(null, { status: 403 })
      }
    }
    const key = params.get('launch')
    const entry = key ? launches.get(key) : undefined
    const { serveInvestment } = await import('./server')
    if (call.host) {
      return serveInvestment(call, c)
    }
    const check = privateAudience
    if (
      !key ||
      !entry ||
      entry.botId !== call.owner ||
      entry.credentialId !== call.credentialId ||
      !check
    ) {
      return new Response(null, { status: 403 })
    }
    const session = entry.sessionId
    let calling: boolean
    try {
      calling = JSON.parse(call.body?.toString() ?? '{}').method === 'tools/call'
    } catch {
      return new Response(null, { status: 400 })
    }
    const active = () =>
      check === privateAudience &&
      launches.get(key) === entry &&
      (session || (!calling && entry.probeUntil && Date.now() < entry.probeUntil))
    const allowed = () =>
      active() ? check(call.owner, session, calling).catch(() => undefined) : undefined
    const turn = await allowed()
    if (!turn || !active()) {
      return new Response(null, { status: 403 })
    }
    const result = await serveInvestment(call, c, session, !session)
    return (await allowed()) === turn && active() ? result : new Response(null, { status: 403 })
  }
}
