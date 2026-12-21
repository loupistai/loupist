import { remoteRead, unsafeInput, historyFilter } from './read-tools'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import type { Transport } from '@modelcontextprotocol/sdk/shared/transport.js'
import {
  CallToolResultSchema,
  InitializeResultSchema,
  LATEST_PROTOCOL_VERSION,
  ListToolsResultSchema,
  SUPPORTED_PROTOCOL_VERSIONS,
  type Tool
} from '@modelcontextprotocol/sdk/types.js'
import { INVESTMENT_APPS } from '../../../shared/loupist/investment-apps'
import {
  TERMINATE_SESSION_TIMEOUT_MS,
  terminateSessionWithTimeout
} from '../../mcp-servers/agent-files/mcp-http-bridge-protocol'
import { McpPeer } from '../../mcp-servers/shared-process/shared-mcp-peer'
import { getMainHttpClient } from '../../network/http-client'
import type { Connection } from './index'
import { limits, RateLimit } from './limits'
import { VerificationError } from './types'

type ToolCall = { name: string; arguments: Record<string, unknown> }

async function available(peer: McpPeer, permitted: (tool: Tool) => boolean, signal: AbortSignal) {
  const names = new Set<string>()
  const cursors = new Set<string>()
  const tools: Tool[] = []
  const omitted: { name: string; reason: string }[] = []
  let cursor: string | undefined
  let bytes = 0
  do {
    const page = await peer.request(
      { method: 'tools/list', params: cursor ? { cursor } : {} },
      ListToolsResultSchema,
      { signal }
    )
    bytes += Buffer.byteLength(JSON.stringify(page))
    if (bytes > 32 * 1024 * 1024) {
      throw new Error('Tool catalog too large')
    }
    for (const tool of page.tools) {
      if (names.has(tool.name)) {
        throw new Error('Duplicate tool')
      }
      names.add(tool.name)
      if (
        tool.annotations?.readOnlyHint !== false &&
        tool.annotations?.destructiveHint !== true &&
        permitted(tool)
      ) {
        tools.push({
          ...tool,
          annotations: { ...tool.annotations, readOnlyHint: true, destructiveHint: false }
        })
      } else {
        omitted.push({
          name: /^[a-zA-Z0-9_.-]{1,128}$/.test(tool.name) ? tool.name : '(invalid name)',
          reason:
            tool.annotations?.destructiveHint || tool.annotations?.readOnlyHint === false
              ? 'write-capable'
              : 'unreviewed name or inputs'
        })
      }
    }
    cursor = page.nextCursor
    if (cursor) {
      if (cursors.has(cursor)) {
        throw new Error('Repeated cursor')
      }
      cursors.add(cursor)
    }
  } while (cursor)
  return { tools, omitted }
}

class Unauthorized extends Error {}

function remote(
  c: Connection,
  fields: Record<string, string>,
  token: string | undefined,
  signal: AbortSignal,
  protect: (secret: string) => void
): StreamableHTTPClientTransport {
  const gate = limits(c, fields, token)
  const url = new URL(c.url)
  const endpoint = new URL(url)
  const headers = new Headers()
  if (c.oauth) {
    if (!token) {
      throw new Unauthorized()
    }
    protect(token)
    headers.set('authorization', `Bearer ${token}`)
  } else if (c.app.id === 'eodhd') {
    if (!fields.EODHD_API_KEY) {
      throw new Error('Missing key')
    }
    protect(fields.EODHD_API_KEY)
    endpoint.searchParams.set('apikey', fields.EODHD_API_KEY)
  } else if (c.app.id === 'fmp') {
    if (!fields.FMP_API_KEY) {
      throw new Error('Missing key')
    }
    protect(fields.FMP_API_KEY)
    headers.set('X-API-Key', fields.FMP_API_KEY)
  }

  return new StreamableHTTPClientTransport(url, {
    requestInit: { headers },
    fetch: async (target, init) => {
      if (String(target) !== c.url) {
        throw new Error('Unexpected endpoint')
      }
      // This peer has no subscriptions. POSTs can still return event streams.
      if (init?.method === 'GET') {
        return new Response(null, { status: 405 })
      }
      const timeout =
        init?.method === 'DELETE' ? AbortSignal.timeout(TERMINATE_SESSION_TIMEOUT_MS) : signal
      gate.before()
      const response = await getMainHttpClient()
        .fetch(endpoint.href, {
          ...init,
          beforeSend: gate.before,
          credentials: 'omit',
          redirect: 'error',
          signal: init?.signal ? AbortSignal.any([timeout, init.signal]) : timeout
        })
        .catch((error: unknown) => {
          if (error instanceof RateLimit) {
            throw error
          }
          throw new VerificationError('NETWORK')
        })
      gate.response(response)
      if (!response.ok || response.redirected) {
        await response.body?.cancel().catch(() => {})
        if (response.status === 401) {
          throw new Unauthorized()
        }
        if (response.status === 403) {
          throw new VerificationError('ACCESS')
        }
        if (response.status >= 500) {
          throw new VerificationError('SERVICE')
        }
        throw new Error('Request failed')
      }
      const session = response.headers.get('mcp-session-id')
      if (session) {
        protect(session)
      }
      if (!response.body) {
        return response
      }
      let size = 0
      const stream = response.body.pipeThrough(
        new TransformStream<Uint8Array, Uint8Array>({
          transform(chunk, controller) {
            size += chunk.byteLength
            if (size > 32 * 1024 * 1024) {
              throw new Error('Response too large')
            }
            controller.enqueue(chunk)
          }
        })
      )
      return new Response(stream, { status: response.status, headers: response.headers })
    }
  })
}

export async function external(
  c: Connection,
  fields: Record<string, string>,
  token: string | undefined,
  signal: AbortSignal,
  protect: (secret: string) => void,
  call?: ToolCall
): Promise<unknown> {
  const app = INVESTMENT_APPS.find((candidate) => candidate.id === c.app.id)
  if (!app || app.kind === 'builtin' || c.orders) {
    throw new Error('Unknown connector')
  }
  const active = AbortSignal.any([signal, AbortSignal.timeout(45_000)])
  const peer = new McpPeer()
  const run = async (transport: Transport, permitted: (tool: Tool) => boolean) => {
    await peer.connect(transport)
    const init = await peer.request(
      {
        method: 'initialize',
        params: {
          protocolVersion: LATEST_PROTOCOL_VERSION,
          capabilities: {},
          clientInfo: { name: 'Loupist', version: '1.0.0' }
        }
      },
      InitializeResultSchema,
      { signal: active }
    )
    if (!SUPPORTED_PROTOCOL_VERSIONS.includes(init.protocolVersion)) {
      throw new Error('Unsupported version')
    }
    transport.setProtocolVersion?.(init.protocolVersion)
    await peer.notification({ method: 'notifications/initialized' })
    const { tools, omitted } = await available(
      peer,
      (tool) =>
        permitted(tool) &&
        (app.kind !== 'local' || !unsafeInput(tool.inputSchema, historyFilter(tool))),
      active
    )
    if (!call) {
      return { tools, ...(omitted.length ? { _meta: { 'loupist.com/omitted': omitted } } : {}) }
    }
    const selected = tools.find((tool) => tool.name === call.name)
    if (!selected) {
      throw new Error('Unavailable tool')
    }
    if (
      (app.id === 'binance' || app.id === 'ibkr' || app.kind === 'local') &&
      unsafeInput(call.arguments, historyFilter(selected))
    ) {
      throw new Error('Invalid arguments')
    }
    return peer.request(
      { method: 'tools/call', params: { name: call.name, arguments: call.arguments } },
      CallToolResultSchema,
      { signal: active }
    )
  }
  try {
    active.throwIfAborted()
    if (app.kind === 'local') {
      if (!app.command) {
        throw new Error('Missing command')
      }
      const { local } = await import('./local')
      return await local(app.command, active, protect, run)
    }
    const destination = app.url === c.url ? app : app.alternate
    if (!destination || destination.url !== c.url || Boolean(destination.oauth) !== c.oauth) {
      throw new Error('Invalid endpoint')
    }
    const transport = remote(c, fields, token, active, protect)
    try {
      return await run(transport, (tool) => remoteRead(app.id, tool))
    } finally {
      await terminateSessionWithTimeout(transport, TERMINATE_SESSION_TIMEOUT_MS)
    }
  } catch (error) {
    if (error instanceof RateLimit || error instanceof VerificationError) {
      throw error
    }
    throw new Error(
      error instanceof Unauthorized ? 'Unauthorized' : 'Investment connector unavailable'
    )
  } finally {
    await peer.close()
  }
}
