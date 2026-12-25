import { z } from 'zod'
import {
  LATEST_PROTOCOL_VERSION,
  SUPPORTED_PROTOCOL_VERSIONS
} from '@modelcontextprotocol/sdk/types.js'
import type { ManagedToolCall } from '../../bots/bot-tool-extensions'
import * as brokers from './brokers'
import { dataTools, verifyData } from './data'
import { tool, type AdapterTool } from './adapter-tool'
import { hasBrokerAccount } from '../../../shared/loupist/investment-fields'
import type { Connection } from './index'
import { RateLimit } from './limits'
import { OrderDenied, submitOrder } from './orders'
import { context, protection } from './transport'
import { NoTossQuote } from './brokers/toss'
import {
  investmentProblems,
  type InvestmentProblem
} from '../../../shared/loupist/investment-problems'
import { denied, isResponseObject, VerificationError, type Context } from './types'

export function adapterTools(
  c: Connection,
  ctx: Context,
  signal: AbortSignal,
  grantActive?: () => Promise<boolean>
): AdapterTool[] {
  if (!c.app.orders) {
    return dataTools(ctx)
  }
  const crypto = ctx.id === 'upbit' || ctx.id === 'bithumb'
  const symbol = z.string().regex(crypto ? /^KRW-[A-Z0-9]{1,16}$/ : /^\d{6}$/)
  const toss = ctx.id === 'toss'
  const quoteSymbol = z
    .string()
    .trim()
    .toUpperCase()
    .regex(crypto ? /^KRW-[A-Z0-9]{1,16}$/ : /^[0-9A-Z]{6}$/)
  const amount = z
    .string()
    .regex(crypto ? /^(?:0|[1-9]\d{0,14})(?:\.\d{1,8})?$/ : /^[1-9]\d{0,11}$/)
    .refine((v) => Number(v) > 0)
  const tools = [
    tool(
      'quote',
      crypto
        ? 'KRW market quote, e.g. KRW-BTC.'
        : 'KRX quote for a six-character Korean symbol, e.g. 0101N0.',
      z.strictObject({ symbol: quoteSymbol }),
      (p) => brokers.quote(ctx, p.symbol)
    )
  ]
  if (!hasBrokerAccount(c.app, ctx.fields)) {
    return tools
  }
  tools.push(
    tool(
      'account',
      toss
        ? 'Holdings and valuation. Cash balance is excluded.'
        : 'Balances and holdings. KIS and Kiwoom return the first page only.',
      z.strictObject({}),
      () => brokers.balance(ctx)
    )
  )
  if (c.orders) {
    tools.push(
      tool(
        'limit_order',
        `Submit one ${c.environment} KRW limit order. Only submit an order on a direct owner request. Do not retry automatically.`,
        z.strictObject({ symbol, side: z.enum(['buy', 'sell']), quantity: amount, price: amount }),
        (order) => submitOrder(c, ctx, order, signal, grantActive),
        true
      )
    )
  }
  return tools
}

export async function verify(c: Connection, fields: Record<string, string>, signal: AbortSignal) {
  const { protect } = protection(fields)
  if (c.app.kind !== 'builtin') {
    const { external } = await import('./external')
    const listing = await external(c, fields, undefined, signal, protect)
    if (!isResponseObject(listing) || !Array.isArray(listing.tools) || !listing.tools.length) {
      throw new Error('No available read tools')
    }
    return
  }
  const ctx = context(c, fields, protect, signal)
  await (c.app.orders ? brokers.verify(ctx) : verifyData(ctx))
}

function content(text: string, isError = false) {
  return { content: [{ type: 'text', text }], ...(isError ? { isError } : {}) }
}
function failure(error: unknown, order: boolean) {
  if (error instanceof OrderDenied) {
    return 'Order refused. An active local owner connection with orders enabled is required.'
  }
  if (order) {
    return 'Order status unknown. Check the account’s order history before submitting again.'
  }
  return 'Request failed. Check the input and reconnect this app in Loupist if needed.'
}

export async function serveInvestment(
  call: ManagedToolCall,
  c: Connection,
  grantActive?: () => Promise<boolean>,
  probe = false,
  hints?: Context['hints']
): Promise<Response> {
  if (call.method !== 'POST') {
    return new Response(null, { status: 405 })
  }
  const fields = call.answer.managedFields ?? {}
  const { scrub, protect } = protection(fields, call.answer.bearer)
  const signal = call.signal
  let id: string | number | null = null
  let order = false
  let calling = false
  let managedProblem: InvestmentProblem | undefined
  const broker = c.app.orders || ['alpaca', 'binance', 'ibkr', 'ccxt'].includes(c.app.id)
  const label = broker ? (c.environment === 'paper' ? 'Paper (simulated)' : 'Live') : ''
  const meta = {
    'loupist.com/source': 'external',
    'loupist.com/connector': c.app.id,
    ...(broker ? { 'loupist.com/environment': c.environment } : {})
  }
  const reply = (data: unknown) => {
    if (isResponseObject(data)) {
      if (broker && Array.isArray(data.tools)) {
        for (const tool of data.tools) {
          tool.description = `[${label}] ${tool.description ?? tool.name}`
        }
      }
      if (calling) {
        data._meta = meta
        if (broker && Array.isArray(data.content)) {
          data.content.unshift({ type: 'text', text: `${c.app.name} · ${label}` })
        }
      }
    }
    return Object.assign(Response.json({ jsonrpc: '2.0', id, result: data }), {
      managedProblem,
      managedCall: calling
    })
  }
  const refuse = (message: string, code = -32602) =>
    Object.assign(Response.json({ jsonrpc: '2.0', id, error: { code, message } }), {
      managedProblem
    })
  try {
    const request = z
      .object({
        jsonrpc: z.literal('2.0'),
        method: z.string(),
        id: z.union([z.string(), z.number()]).optional(),
        params: z.record(z.string(), z.unknown()).optional()
      })
      .parse(JSON.parse(call.body?.toString() ?? ''))
    const { method, params } = request
    if (request.id === undefined) {
      return new Response(null, { status: 202 })
    }
    id = request.id
    if (method === 'initialize') {
      const version = params?.protocolVersion
      return reply({
        protocolVersion:
          typeof version === 'string' && SUPPORTED_PROTOCOL_VERSIONS.includes(version)
            ? version
            : LATEST_PROTOCOL_VERSION,
        serverInfo: { name: `Loupist ${c.app.name}`, version: '1.0.0' },
        capabilities: { tools: {} }
      })
    }
    if (method === 'ping') {
      return reply({})
    }
    if (method !== 'tools/list' && method !== 'tools/call') {
      return refuse('Method not found.', -32601)
    }
    calling = method === 'tools/call'
    if (probe && calling) {
      return denied('workspace', 'probe-only')
    }
    const target = calling
      ? z
          .object({ name: z.string(), arguments: z.record(z.string(), z.unknown()).default({}) })
          .parse(params)
      : undefined
    signal.throwIfAborted()
    if (c.app.kind !== 'builtin') {
      const { external } = await import('./external')
      return reply(scrub(await external(c, fields, call.answer.bearer, signal, protect, target)))
    }
    const tools = adapterTools(
      c,
      { ...context(c, fields, protect, signal), hints },
      signal,
      grantActive
    )
    if (!target) {
      return reply({
        tools: tools.map((t) => ({
          name: t.name,
          description: t.description,
          inputSchema: z.toJSONSchema(t.schema, { io: 'input', target: 'draft-7' }),
          annotations: { readOnlyHint: !t.order, destructiveHint: t.order === true }
        }))
      })
    }
    const selected = tools.find((t) => t.name === target.name)
    if (!selected) {
      if (
        (target.name === 'account' || target.name === 'limit_order') &&
        c.app.fields.some((field) => field.key.endsWith('_ACCOUNT')) &&
        !hasBrokerAccount(c.app, fields)
      ) {
        managedProblem = 'ACCOUNT'
        return refuse(investmentProblems.ACCOUNT)
      }
      return refuse(
        target.name === 'limit_order'
          ? 'Orders are disabled for this connection.'
          : 'Unknown or disabled tool.'
      )
    }
    if (!selected.schema.safeParse(target.arguments).success) {
      return refuse('Invalid tool arguments.')
    }
    order = selected.order === true
    const result = await selected.run(target.arguments)
    return reply(content(JSON.stringify(scrub(result))))
  } catch (error) {
    if (c.oauth && error instanceof Error && error.message === 'Unauthorized') {
      return new Response(null, { status: 401 })
    }
    if (error instanceof RateLimit || (error instanceof Error && error.message === 'EGW00133')) {
      managedProblem = 'quota'
      const retryAfterSeconds = error instanceof RateLimit ? error.retryAfterSeconds : 60
      const code = error instanceof RateLimit ? error.code : 'EGW00133'
      const message = `${c.app.name} ${code}. Do not retry automatically. Retry-After: ${retryAfterSeconds} seconds.${order ? ' Check order history first.' : ''}`
      const data = { code, retryable: false, retryAfterSeconds }
      return calling
        ? reply({ ...content(message, true), structuredContent: data })
        : Object.assign(
            Response.json({ jsonrpc: '2.0', id, error: { code: -32000, message, data } }),
            { managedProblem }
          )
    }
    if (error instanceof NoTossQuote) {
      return reply(content('Toss returned no matching KRX quote. Check the symbol.', true))
    }
    if (!order) {
      managedProblem =
        error instanceof VerificationError
          ? error.reason
          : error instanceof Error && error.message === 'Unauthorized'
            ? 'AUTH'
            : undefined
    }
    const message = managedProblem ? investmentProblems[managedProblem] : failure(error, order)
    return calling ? reply(content(message, true)) : refuse(message, -32000)
  }
}
