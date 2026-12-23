import { lifecycle } from '../../core-desktop/lifecycle-coordinator'
import { protection } from './transport'
import { afterEach, expect, it } from 'vitest'
import type { AgentJournalRenderItem } from '../../../shared/agent-session/journal/agent-session-journal-types'
import { INVESTMENT_APPS, investmentApps } from '../../../shared/loupist/investment-apps'
import { journalSubmission, PERSON_SEND } from '../../bots/bot-journal-submission.test-fixture'
import { setMainHttpClient } from '../../network/http-client'
import { connection, type Connection } from './index'
import { OrderDenied, ownerTurn, submitOrder } from './orders'
import { serveInvestment } from './server'
import type { Context, Order } from './types'

afterEach(() => setMainHttpClient(null))
const signal = new AbortController().signal
const app = (id: string) => INVESTMENT_APPS.find((a) => a.id === id)!
const fields = { UPBIT_ACCESS_KEY: 'access-priv', UPBIT_SECRET_KEY: 'token-priv' }
const order: Order = { symbol: 'KRW-BTC', side: 'buy', quantity: '0.005', price: '12345000' }
const live = connection(app('upbit'), 'live', true)
function rpc(
  c: Connection,
  values: Record<string, string>,
  name?: string,
  args: Record<string, unknown> = {}
) {
  const body = Buffer.from(
    JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      ...(name
        ? { method: 'tools/call', params: { name, arguments: args } }
        : { method: 'tools/list' })
    })
  )
  return serveInvestment(
    {
      host: false,
      owner: 'b',
      credentialId: 'cred',
      path: '',
      signal,
      method: 'POST',
      body,
      answer: { kind: 'ready', url: c.url, headers: {}, session: 's', managedFields: values }
    },
    c
  )
}

it('adds regional connectors only for Korean locales or explicit opt-in', () => {
  const global = investmentApps('en-US', false)
  expect(global.every((a) => a.region === 'global')).toBe(true)
  expect(investmentApps('ko-KR', false)).toEqual(investmentApps('fr', true))
  expect(investmentApps('ko', false).filter((a) => a.region === 'kr')).toHaveLength(8)
})

it.each(['kis', 'kiwoom', 'toss', 'upbit', 'bithumb'])(
  'refuses disabled or unattributed %s orders and never offers writes as reads',
  async (id) => {
    const a = app(id)
    const values = Object.fromEntries(
      a.fields.map((f) => [f.key, f.key.endsWith('_ACCOUNT') ? '1234567801' : 'private'])
    )
    const disabled = connection(a, 'live', false)
    const enabled = connection(a, 'live', true)
    const read = { readOnlyHint: true, destructiveHint: false }
    const reads = [
      { name: 'quote', annotations: read },
      { name: 'account', annotations: read }
    ]
    expect(await (await rpc(disabled, values)).json()).toMatchObject({ result: { tools: reads } })
    expect(await (await rpc(enabled, values)).json()).toMatchObject({
      result: {
        tools: [
          ...reads,
          { name: 'limit_order', annotations: { readOnlyHint: false, destructiveHint: true } }
        ]
      }
    })
    const valid =
      id === 'upbit' || id === 'bithumb' ? order : { ...order, symbol: '005930', quantity: '2' }
    expect(await (await rpc(disabled, values, 'limit_order', valid)).json()).toMatchObject({
      error: { code: -32602 }
    })
    expect(
      await (await rpc(enabled, values, 'limit_order', { ...valid, confirmed: true })).json()
    ).toMatchObject({ error: { code: -32602 } })
    expect(await (await rpc(enabled, values, 'limit_order', valid)).json()).toMatchObject({
      result: {
        isError: true,
        _meta: { 'loupist.com/environment': 'live' },
        content: [{}, { text: expect.stringContaining('active local owner') }]
      }
    })
  }
)

it('rejects missing identity, automation runs, a shared device and a mixed turn', () => {
  const sent = journalSubmission({ clientMessageId: 'c', providerItemId: 'u', ...PERSON_SEND })
  const message = { kind: 'message', role: 'user', blocks: [], typedBy: { by: 'host' } } as const
  const row = (itemId: string, sequence: number, body: unknown): AgentJournalRenderItem =>
    // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: journal projection with only fields used in attribution.
    ({ itemId, body, sequence, observedAt: sequence, revision: 1 }) as AgentJournalRenderItem
  const turn = row('t', 2, { kind: 'turn', turnId: 'p', state: 'running', userItemId: 'u' })
  const items = [row('u', 1, message), turn]
  expect(ownerTurn(items, [sent])).toBe('t')
  expect(ownerTurn(items, [])).toBeNull()
  const shared = {
    ...message,
    typedBy: { by: 'device', deviceId: 'share', accountId: 'other', own: false }
  }
  for (const body of [
    shared,
    { ...message, automationRun: { id: 'run' } },
    { ...message, typedBy: { by: 'agent' } },
    { ...message, typedBy: undefined }
  ]) {
    expect(ownerTurn([row('u', 1, body), turn], [sent])).toBeNull()
  }
  expect(
    ownerTurn(
      [...items, { ...row('s', 3, shared), turnScope: { kind: 'turn', turnItemId: 't' } }],
      [sent]
    )
  ).toBeNull()
})

it('submits only on a current owner turn and protects in-flight orders during shutdown', async () => {
  const submitted: string[] = []
  const ctx: Context = {
    id: 'upbit',
    environment: 'live',
    fields,
    protect: () => {},
    request: async (_url, init) => {
      expect(lifecycle.inspect('manual-update')).toEqual([
        { severity: 'hard-safety', code: 'order-submit' }
      ])
      expect(() => lifecycle.reserve('relaunch')).toThrow('order-submit')
      submitted.push(String(init?.body))
      return { uuid: 'receipt' }
    }
  }
  const send = (current: () => Promise<boolean>) => submitOrder(live, ctx, order, signal, current)
  await expect(send(async () => false)).rejects.toThrow(OrderDenied)
  const checks = [true, false]
  await expect(send(async () => checks.shift() ?? false)).rejects.toThrow(OrderDenied)
  expect(submitted).toEqual([])
  await expect(send(async () => true)).resolves.toEqual({ orderId: 'receipt' })
  expect(submitted).toHaveLength(1)
  expect(lifecycle.inspect('manual-update')).toEqual([])
})

it('protects query credentials and blocks repeat OpenDART quota calls without forwarding errors', async () => {
  const key = 'd'.repeat(40)
  let attempts = 0
  setMainHttpClient({
    proxySession: () => null,
    fetch: async (url, init) => {
      init?.beforeSend?.()
      attempts++
      if (attempts === 1) {
        return Response.json({ status: '000', url, [key]: key })
      }
      if (attempts === 2) {
        throw new Error(url)
      }
      return Response.json({ status: '020', message: url })
    }
  })
  const request = async () =>
    (await rpc(connection(app('dart'), 'live', false), { DART_API_KEY: key }, 'disclosures')).text()
  for (let i = 0; i < 4; i++) {
    const text = await request()
    expect(text).not.toContain(key)
    if (!i) {
      expect(text).toContain('[redacted]')
    }
    if (i > 1) {
      expect(JSON.parse(text)).toMatchObject({
        result: {
          isError: true,
          structuredContent: {
            code: 'DAILY_QUOTA',
            retryable: false,
            retryAfterSeconds: expect.any(Number)
          }
        }
      })
    }
  }
  expect(attempts).toBe(3)
})

it('redacts broker tokens, keys and account numbers and labels simulated results', async () => {
  const values = {
    KIS_APP_KEY: 'sample-key',
    KIS_APP_SECRET: 'private%/secret',
    KIS_ACCOUNT: '1234567801'
  }
  const token = 'generated-token'
  let failed = false
  setMainHttpClient({
    proxySession: () => null,
    fetch: async (url, init) => {
      if (url.includes('/oauth2/')) {
        return Response.json({ access_token: token, expires_in: 3600 })
      }
      const headers = Object.fromEntries(new Headers(init?.headers))
      if (failed) {
        throw new Error(JSON.stringify({ url, headers }))
      }
      return Response.json({
        rt_cd: '0',
        url,
        headers,
        encoded: encodeURIComponent(values.KIS_APP_SECRET),
        account: 1234567801
      })
    }
  })
  const c = connection(app('kis'), 'paper', false)
  for (failed of [false, true]) {
    const text = await (await rpc(c, values, 'account')).text()
    expect(text).toContain('Paper (simulated)')
    for (const secret of [
      ...Object.values(values),
      '12345678',
      encodeURIComponent(values.KIS_APP_SECRET),
      token
    ]) {
      expect(text).not.toContain(secret)
    }
    if (!failed) {
      expect(text).toContain('[redacted]')
    } else {
      expect(text).toContain('"isError":true')
    }
  }
})

it('preserves typed dates and balances without restoring account identifiers', () => {
  const { scrub } = protection({ KIS_ACCOUNT: '2026122101', TOSS_ACCOUNT: '654321' }, '20261222')
  expect(
    scrub({
      date: '20261221',
      amount: 20261221,
      price: 2026122101,
      id: '20261221',
      dt: '20261222',
      account: { accountNo: '654321', balance: 50, note: 'hidden' }
    })
  ).toEqual({
    date: '20261221',
    amount: 20261221,
    price: '[redacted]',
    id: '[redacted]',
    dt: '[redacted]',
    account: { balance: 50 }
  })
})

it('accepts Korean alphanumeric Toss quotes only on the read path and distinguishes empty holdings', async () => {
  const c = connection(app('toss'), 'live', true)
  const values = {
    TOSS_CLIENT_ID: 'quotes-client',
    TOSS_CLIENT_SECRET: 'secret',
    TOSS_ACCOUNT: '1'
  }
  const prices: string[] = []
  setMainHttpClient({
    proxySession: () => null,
    fetch: async (url) => {
      const { pathname, searchParams } = new URL(url)
      if (pathname.endsWith('/token')) {
        return Response.json({ access_token: 'tok', expires_in: 3600 })
      }
      if (pathname.endsWith('/holdings')) {
        return Response.json({ result: [] })
      }
      const symbol = searchParams.get('symbols')!
      prices.push(symbol)
      return Response.json({
        result: symbol === '0101N0' ? [{ symbol, currency: 'KRW', lastPrice: '12000' }] : []
      })
    }
  })
  const quote = async (symbol: string) => (await rpc(c, values, 'quote', { symbol })).json()
  expect(JSON.stringify(await quote('0101N0'))).toContain('12000')
  expect(await quote('AAPL')).toMatchObject({ error: { code: -32602 } })
  expect(
    await (
      await rpc(c, values, 'limit_order', { ...order, symbol: '0101N0', quantity: '1' })
    ).json()
  ).toMatchObject({ error: { code: -32602 } })
  expect(await quote('000000')).toMatchObject({ result: { isError: true } })
  expect(await (await rpc(c, values, 'account')).json()).toMatchObject({
    result: { content: [{}, { text: '[]' }] }
  })
  expect(prices).toEqual(['0101N0', '000000'])
})
