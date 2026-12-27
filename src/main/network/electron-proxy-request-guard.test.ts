import { applyProxySettingsToSession, awaitProxySessionApplication } from './proxy-settings'

import type { Session } from 'electron'
import { afterEach, expect, it, vi } from 'vitest'
import { installElectronProxyRequestGuard } from './electron-proxy-request-guard'
import { getMainHttpClient, setMainHttpClient } from './http-client'

afterEach(() => {
  vi.unstubAllEnvs()
  setMainHttpClient(null)
})

function request(url: string): Promise<Electron.CallbackResponse> {
  return new Promise((resolve) => {
    const session = {
      webRequest: {
        onBeforeRequest(listener: (details: { url: string }, respond: typeof resolve) => void) {
          listener({ url }, resolve)
        }
      }
    }
    // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: The guard only registers this listener and keys readiness by session identity.
    installElectronProxyRequestGuard(session as unknown as Session)
  })
}

const live = [
  'https://api.openai.com/v1',
  'wss://api.openai.com/v1/realtime',
  'https://api.anthropic.com/v1/messages',
  'https://github.com/loupistai/loupist',
  'http://localhost:8000/mcp',
  'ws://localhost:8000/feed',
  'ftp://example.org/data'
]

it.each(['1', undefined])(
  'admits provider and feed requests while denying upstream services (background %s)',
  async (background) => {
    vi.stubEnv('ORCA_BACKGROUND_LAUNCH', background)
    setMainHttpClient({ fetch: async () => new Response('ok'), proxySession: () => null })
    for (const url of live) {
      expect(await request(url)).toEqual({})
      expect((await getMainHttpClient().fetch(url)).ok).toBe(true)
    }
    for (const url of [
      'https://onorca.dev',
      'wss://api.orca.dev',
      'https://stablyai.com',
      'https://stably.ai',
      'https://us.i.posthog.com',
      'https://ingest.sentry.io',
      'https://github.com/StablyAI/orca',
      'https://api.github.com/repos/stablyai/orca'
    ]) {
      expect(await request(url)).toEqual({ cancel: true })
      await expect(getMainHttpClient().fetch(url)).rejects.toThrow(/Upstream/)
    }
  }
)

type RequestGuard = (
  details: { url: string },
  answer: (response: Electron.CallbackResponse) => void
) => void

afterEach(() => {
  vi.useRealTimers()
})

it.each([
  ['resolve', 'fulfilled', {}],
  ['reject', 'rejected', { cancel: true }]
] as const)(
  'holds a request through a proxy edit queued as DIRECT settles (%s)',
  async (settle, status, expected) => {
    vi.useFakeTimers()
    const started = Promise.withResolvers<void>()
    const applying = Promise.withResolvers<void>()
    let guard!: RequestGuard
    const session = {
      resolveProxy: async () => 'DIRECT',
      setProxy: () => {
        started.resolve()
        return applying.promise
      },
      webRequest: {
        onBeforeRequest: (listener: RequestGuard) => {
          guard = listener
        }
      }
    }
    // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: the guard only uses the proxy and webRequest surfaces above.
    installElectronProxyRequestGuard(session as unknown as Electron.Session)

    const direct = applyProxySettingsToSession(session, {}, { env: {} })
    const edit = awaitProxySessionApplication(session).then(() =>
      applyProxySettingsToSession(session, { httpProxyUrl: 'http://proxy.test:8080' })
    )
    const responses: Electron.CallbackResponse[] = []
    guard({ url: 'https://example.test/' }, (response) => responses.push(response))

    await direct
    await started.promise
    expect(responses).toEqual([])
    const result = Promise.allSettled([edit])
    applying[settle]()
    await vi.runAllTimersAsync()
    const [outcome] = await result
    expect(outcome.status).toBe(status)
    expect(responses).toEqual([expected])
  }
)

it('lets the app page through while policy is pending and after it fails', async () => {
  vi.useFakeTimers()
  let guard!: RequestGuard
  const session = {
    resolveProxy: () => new Promise<string>(() => {}),
    setProxy: vi.fn(async () => {}),
    webRequest: {
      onBeforeRequest: (listener: RequestGuard) => {
        guard = listener
      }
    }
  }
  // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: the guard only uses the proxy and webRequest surfaces above.
  installElectronProxyRequestGuard(session as unknown as Electron.Session)

  const applying = applyProxySettingsToSession(
    session,
    {},
    { env: { HTTPS_PROXY: 'http://proxy.test:8080' } }
  )
  const result = Promise.allSettled([applying])

  const fileResponses: Electron.CallbackResponse[] = []
  const httpsResponses: Electron.CallbackResponse[] = []
  guard({ url: 'file:///app/index.html' }, (response) => fileResponses.push(response))
  guard({ url: 'https://example.test/' }, (response) => httpsResponses.push(response))

  expect(fileResponses).toEqual([{}])
  expect(httpsResponses).toEqual([])

  await vi.advanceTimersByTimeAsync(10_000)
  const [outcome] = await result
  expect(outcome.status).toBe('rejected')
  expect(httpsResponses).toEqual([{ cancel: true }])

  guard({ url: 'file:///app/index.html' }, (response) => fileResponses.push(response))
  expect(fileResponses).toEqual([{}, {}])
})
