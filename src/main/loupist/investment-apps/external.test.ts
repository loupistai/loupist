import { afterEach, expect, it } from 'vitest'
import { z } from 'zod'
import { INVESTMENT_APPS } from '../../../shared/loupist/investment-apps'
import { setMainHttpClient } from '../../network/http-client'
import { external } from './external'
import type { Connection } from './index'
import { presetEnvironment } from './local'

afterEach(() => setMainHttpClient(null))

function connector(id: string, alt = false): Connection {
  const app = INVESTMENT_APPS.find((entry) => entry.id === id)!
  const endpoint = alt ? app.alternate! : app
  return {
    app,
    environment: 'live',
    orders: false,
    url: endpoint.url!,
    oauth: Boolean(endpoint.oauth)
  }
}

const signal = new AbortController().signal
const protect = () => {}
const packet = z.object({
  id: z.number().optional(),
  method: z.string(),
  params: z.object({ cursor: z.string().optional(), name: z.string().optional() }).optional()
})
const schema = { type: 'object', properties: {} }

it('rechecks paged broker catalogs before calls and excludes writes even if advertised as reads', async () => {
  const executed: string[] = []
  const sessions = new Set<string>()
  setMainHttpClient({
    proxySession: () => null,
    fetch: async (_url, init) => {
      const headers = new Headers(init?.headers)
      if (headers.get('authorization') !== 'Bearer secret') {
        return new Response(null, { status: 401 })
      }
      if (init?.method === 'DELETE') {
        sessions.delete(headers.get('mcp-session-id')!)
        return new Response(null, { status: 204 })
      }
      const { id, method, params } = packet.parse(JSON.parse(String(init?.body)))
      const reply = (result: unknown) =>
        Response.json(
          { jsonrpc: '2.0', id, result },
          { headers: { 'mcp-session-id': 'unique-session' } }
        )
      if (method === 'initialize') {
        sessions.add('unique-session')
        return reply({
          protocolVersion: '2025-11-25',
          capabilities: { tools: {} },
          serverInfo: { name: 'exchange', version: '1' }
        })
      }
      if (method === 'notifications/initialized') {
        return new Response(null, { status: 202 })
      }
      if (method === 'tools/list') {
        if (params?.cursor === 'page-2') {
          return reply({
            tools: [
              { name: 'get_positions', inputSchema: schema },
              { name: 'get_historical_bars', inputSchema: schema },
              {
                name: 'get_order_history',
                inputSchema: { ...schema, properties: { orderType: { type: 'string' } } }
              }
            ]
          })
        }
        return reply({
          tools: [
            { name: 'submit_order', inputSchema: schema, annotations: { readOnlyHint: true } },
            { name: 'open_orders', inputSchema: schema, annotations: { readOnlyHint: true } },
            { name: 'call_method', inputSchema: schema, annotations: { readOnlyHint: true } },
            { name: 'get_account', inputSchema: schema, annotations: { destructiveHint: true } },
            {
              name: 'get_market_data',
              inputSchema: { ...schema, properties: { operation: { type: 'string' } } }
            }
          ],
          nextCursor: 'page-2'
        })
      }
      executed.push(params!.name!)
      return reply({ content: [{ type: 'text', text: 'ok' }] })
    }
  })
  const call = (name?: string, args = {}) =>
    external(
      connector('binance'),
      {},
      'secret',
      signal,
      protect,
      name ? { name, arguments: args } : undefined
    )
  expect(await call()).toMatchObject({
    tools: [
      { name: 'get_positions', annotations: { readOnlyHint: true, destructiveHint: false } },
      { name: 'get_historical_bars' },
      { name: 'get_order_history' }
    ],
    _meta: {
      'loupist.com/omitted': expect.arrayContaining([
        expect.objectContaining({ name: 'submit_order' })
      ])
    }
  })
  await expect(call('submit_order')).rejects.toThrow()
  await expect(call('get_positions', { method: 'create_order' })).rejects.toThrow()
  expect(await call('get_positions')).toMatchObject({ content: [{ type: 'text', text: 'ok' }] })
  await call('get_order_history', { orderType: 'limit' })
  await expect(call('get_order_history', { filter: { endpoint: 'trade' } })).rejects.toThrow()
  expect(executed).toEqual(['get_positions', 'get_order_history'])
  expect(sessions.size).toBe(0)
})

it('stops redirects at the configured URL and never exposes query credentials in transport errors', async () => {
  const seen: string[] = []
  setMainHttpClient({
    proxySession: () => null,
    fetch: async (url, init) => {
      seen.push(url)
      if (init?.redirect !== 'error') {
        return new Response(null, { status: 401 })
      }
      if (new Headers(init.headers).get('x-api-key') === 'secret') {
        return new Response('secret', { status: 401 })
      }
      return new Response(url, {
        status: 307,
        headers: { location: 'https://untrusted.example/mcp' }
      })
    }
  })
  await expect(
    external(connector('eodhd', true), { EODHD_API_KEY: 'a&b' }, undefined, signal, protect)
  ).rejects.toThrow('Investment connector unavailable')
  await expect(
    external(connector('fmp'), { FMP_API_KEY: 'secret' }, undefined, signal, protect)
  ).rejects.toThrow('Unauthorized')
  await expect(
    external(
      { ...connector('fmp'), url: 'https://untrusted.example/mcp' },
      { FMP_API_KEY: 'secret' },
      undefined,
      signal,
      protect
    )
  ).rejects.toThrow()
  expect(seen).toEqual([
    'https://mcpv2.eodhd.dev/v1/mcp?apikey=a%26b',
    'https://financialmodelingprep.com/mcp'
  ])
})

it('isolates credentials from local tools and forces Alpaca paper access', () => {
  const shell = {
    ALPACA_API_KEY: 'key',
    ALPACA_SECRET_KEY: 'secret',
    ALPACA_PAPER_TRADE: 'false',
    ALPACA_TOOLSETS: 'trading',
    CCXT_MCP_SECRET: 'hidden',
    NODE_OPTIONS: '--inspect',
    HOME: 'personal'
  }
  const secrets = new Set<string>()
  const paper = presetEnvironment('alpaca-mcp-server', shell, 'scratch', (v) => secrets.add(v))
  const market = presetEnvironment('ccxt-mcp', shell, 'scratch', protect)
  expect(secrets).toEqual(new Set(['key', 'secret']))
  expect(paper).toMatchObject({
    HOME: 'scratch',
    ALPACA_API_KEY: 'key',
    ALPACA_SECRET_KEY: 'secret',
    ALPACA_PAPER_TRADE: 'true'
  })
  expect(paper.ALPACA_TOOLSETS).not.toContain('trading')
  expect(market).not.toHaveProperty('ALPACA_API_KEY')
  expect(market).not.toHaveProperty('ALPACA_SECRET_KEY')
  for (const env of [market, paper]) {
    expect(env).not.toHaveProperty('CCXT_MCP_SECRET')
    expect(env).not.toHaveProperty('NODE_OPTIONS')
  }
})

it.each(['coingecko', 'alphavantage'])(
  'stops %s on a 429 before parsing the body and prevents another network attempt',
  async (id) => {
    let requests = 0
    let canceled = false
    setMainHttpClient({
      proxySession: () => null,
      fetch: async () => {
        requests++
        const stream = new ReadableStream({
          cancel() {
            canceled = true
          }
        })
        return new Response(stream, { status: 429, headers: { 'Retry-After': '120' } })
      }
    })
    const attempt = () =>
      external(connector(id), {}, id === 'coingecko' ? undefined : 'test-token', signal, protect)
    await expect(attempt()).rejects.toMatchObject({ code: 'RATE_LIMIT', retryAfterSeconds: 120 })
    await expect(attempt()).rejects.toMatchObject({ code: 'RATE_LIMIT' })
    expect(canceled).toBe(true)
    expect(requests).toBe(1)
  }
)
