import { upgradeInvestment } from './upgrade/investment'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { Worker } from 'node:worker_threads'
import { build } from 'esbuild'
import { afterAll, beforeAll, expect, it, vi } from 'vitest'
import { workerDirectory } from './worker-directory.test-fixture'
import { AssetCache } from './asset-cache'
import { createAssetProfile } from './asset-session'

import { profileStorage, retireStorage } from './storage/client'
let root: string
const directories = new Set<string>()
const scope = 'a'.repeat(64)
const figi = 'BBG999999904'
const entry = { name: ` ${figi} `, market: '', currency: '' }

async function rememberListing(directory: string) {
  const row = {
    figi,
    ticker: '000ZZ',
    name: 'Synthetic',
    marketSector: 'Equity',
    securityType: 'Common Stock',
    exchCode: 'CN',
    compositeFIGI: null,
    shareClassFIGI: null
  }
  const cache = new AssetCache({
    worker: () => new Worker(join(root, 'worker.cjs'), { workerData: { directory } }),
    authorize: () => true,
    transport: async () => ({ status: 200, body: JSON.stringify([{ data: [row] }]) })
  })
  try {
    await cache.lookup(
      { scope, signal: new AbortController().signal },
      { kind: 'figi', value: figi },
      'public'
    )
  } finally {
    await cache.close()
  }
}

it('retains a legacy digest and manual namesake when offline evidence is missing', async () => {
  const directory = await mkdtemp(join(root, 'legacy-'))
  const session = open(directory)
  try {
    await mkdir(join(directory, 'aie-watchlists'), { mode: 0o700 })
    const id = '11111111-1111-4111-8111-111111111111'
    const reference = { figi, digest: 'd'.repeat(64) }
    await writeFile(
      join(directory, 'aie-watchlists', `${scope}.json`),
      JSON.stringify({ formatVersion: 1, scope, rows: [{ id, entry, reference }] }),
      { mode: 0o600 }
    )
    upgradeInvestment(join(directory, 'loupist.sqlite'), {
      watchlists: [join(directory, 'aie-watchlists', `${scope}.json`)]
    })
    expect(await session.request({ action: 'save', entry })).toMatchObject({
      entries: [
        { id, asset: entry, status: 'missing' },
        { asset: entry, status: 'manual' }
      ]
    })
    await rememberListing(directory)
    expect(await session.request({ action: 'read' })).toMatchObject({
      entries: [{ id, status: 'changed' }, { status: 'manual' }]
    })
  } finally {
    await session.close()
  }
})

beforeAll(async () => {
  root = workerDirectory('assets-')
  await build({
    entryPoints: [join(__dirname, './storage/loupist-worker-entry.ts')],
    outfile: join(root, 'storage.cjs'),
    platform: 'node',
    format: 'cjs',
    bundle: true,
    logLevel: 'silent'
  })
  await build({
    entryPoints: [join(__dirname, 'asset-cache/asset-cache-worker-entry.ts')],
    outfile: join(root, 'worker.cjs'),
    platform: 'node',
    format: 'cjs',
    bundle: true,
    logLevel: 'silent'
  })
})

afterAll(async () => {
  await Promise.all([...directories].map(retireStorage))
  await rm(root, { recursive: true, force: true })
})

function createProfile(directory: string) {
  directories.add(directory)
  profileStorage(
    directory,
    () => new Worker(join(root, 'storage.cjs'), { workerData: { directory } })
  )
  return createAssetProfile(
    directory,
    () => new Worker(join(root, 'worker.cjs'), { workerData: { directory } })
  )
}

function open(directory: string, key = scope) {
  const controller = new AbortController()
  const profile = createProfile(directory)
  const session = profile.connect({
    scope: key,
    signal: controller.signal,
    current: () => !controller.signal.aborted,
    close: () => controller.abort()
  })!
  return {
    revoke: session.close,
    close: profile.close,
    request: (command: object) => session.request({ grantId: session.grantId, ...command })
  }
}

it('binds an explicit listing once, separately from a manual namesake, across reopen', async () => {
  const directory = await mkdtemp(join(root, 'profile-'))
  const first = open(directory)
  try {
    await rememberListing(directory)
    const found = await first.request({ action: 'search', query: figi })
    if (found?.action !== 'matches') {
      throw new Error('No matches')
    }
    expect(found.matches.map((match) => match.candidate.figi)).toEqual([figi])
    const token = found.matches[0].token
    expect(await first.request({ action: 'save', entry, token })).toMatchObject({ action: 'list' })
    expect(await first.request({ action: 'save', entry, token })).toMatchObject({
      action: 'changed'
    })
    await first.request({ action: 'save', entry })
  } finally {
    await first.close()
  }
  const other = open(directory, 'b'.repeat(64))
  try {
    expect(await other.request({ action: 'read' })).toMatchObject({ entries: [] })
  } finally {
    await other.close()
  }
  const reopened = open(directory)
  try {
    const result = await reopened.request({ action: 'read' })
    if (result?.action !== 'list') {
      throw new Error('No saved entries')
    }
    expect(result.entries).toMatchObject([
      {
        asset: {
          ...entry,
          candidate: { figi, exchCode: 'CN', shareClassFIGI: null }
        }
      },
      { asset: entry, status: 'manual' }
    ])
    expect(result.entries[1].asset.candidate).toBeUndefined()
  } finally {
    await reopened.close()
  }
})

it('withdraws pending work and refuses a forged scope or a revoked grant', async () => {
  const directory = await mkdtemp(join(root, 'profile-'))
  const session = open(directory)
  try {
    expect(await session.request({ action: 'save', entry, scope })).toBeNull()
    const pending = session.request({ action: 'save', entry })
    session.revoke()
    expect(await pending).toBeNull()
    expect(await session.request({ action: 'read' })).toBeNull()
  } finally {
    await session.close()
  }
  const check = open(directory)
  try {
    expect(await check.request({ action: 'read' })).toMatchObject({ entries: [] })
  } finally {
    await check.close()
  }
})

it('does not replace an unknown or damaged watchlist with an empty book', async () => {
  const directory = await mkdtemp(join(root, 'profile-'))
  const path = join(directory, 'loupist-watchlists', `${scope}.json`)

  await mkdir(join(directory, 'loupist-watchlists'), { mode: 0o700 })
  const saved = JSON.stringify({ formatVersion: 1, scope, rows: [] })
  for (const text of [
    saved.replace('"formatVersion":1', '"formatVersion":2'),
    saved.slice(0, -1),
    '{}'
  ]) {
    await writeFile(path, text, { mode: 0o600 })
    expect(() =>
      upgradeInvestment(join(directory, 'loupist.sqlite'), { watchlists: [path] })
    ).toThrow()
    expect(await readFile(path, 'utf8')).toBe(text)
  }
})

it('binds reuse to the saved revision and rejects withdrawal before another save', async () => {
  const directory = await mkdtemp(join(root, 'reuse-'))
  const session = open(directory)
  const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.parse('2026-12-12T06:00:00Z'))
  try {
    await rememberListing(directory)
    const found = await session.request({ action: 'search', query: figi })
    if (found?.action !== 'matches') {
      throw new Error('No matches')
    }
    const saved = await session.request({ action: 'save', entry, token: found.matches[0].token })
    if (saved?.action !== 'list' || !saved.entries[0].selection) {
      throw new Error('Missing saved selection')
    }
    const { id, selection } = saved.entries[0]
    expect(selection).toMatchObject({
      id: figi,
      source: 'openfigi',
      market: 'CN',
      scope,
      currency: null,
      unit: null,
      stale: false
    })
    const reuse = { action: 'reuse', id, revision: selection.revision }
    const wrong = await session.request({ ...reuse, revision: '0'.repeat(64) })
    expect(wrong?.action === 'list' && !wrong.reused).toBe(true)
    const fresh = await session.request(reuse)
    if (fresh?.action !== 'list' || !fresh.reused) {
      throw new Error('Reference no longer matches')
    }
    clock.mockReturnValue(Date.parse('2026-12-14T06:00:00Z'))
    const offline = await session.request(reuse)
    expect(offline).toMatchObject({
      action: 'list',
      entries: [{ id, status: 'stale' }]
    })
    clock.mockReturnValue(Date.parse('2026-12-12T06:00:00Z'))
    await session.request({ action: 'remove', id })
    expect(
      await session.request({ action: 'save', entry, token: fresh.reused.token })
    ).toMatchObject({ action: 'changed' })
    expect(await session.request({ action: 'read' })).toMatchObject({ entries: [] })
  } finally {
    clock.mockRestore()
    await session.close()
  }
})

it('admits only one concurrent writer per revision and persists the winning receipt', async () => {
  const directory = await mkdtemp(join(root, 'conflict-'))
  const profile = createProfile(directory)
  const connect = () =>
    profile.connect({
      scope,
      signal: new AbortController().signal,
      current: () => true,
      close: () => {}
    })!
  const sessions = [connect(), connect()]
  const replies = await Promise.all(
    sessions.map((s) =>
      s.request({ action: 'save', grantId: s.grantId, entry, expectedRevision: 0 })
    )
  )
  await profile.close()
  await retireStorage(directory)
  expect(replies.map((r) => r?.action).sort()).toEqual(['changed', 'list'])
  const winner = replies.find((r) => r?.action === 'list')
  const reopened = open(directory)
  try {
    expect(await reopened.request({ action: 'read' })).toMatchObject({
      cursor: 1,
      revision: 1,
      objectRef: { kind: 'watchlist', id: scope },
      requestId: winner?.requestId,
      entries: [{ asset: entry }]
    })
  } finally {
    await reopened.close()
  }
})

it('keeps aliases and watch links across enrichment, public lookup and offline restart', async () => {
  const directory = await mkdtemp(join(root, 'listings-'))
  directories.add(directory)
  profileStorage(
    directory,
    () => new Worker(join(root, 'storage.cjs'), { workerData: { directory } })
  )
  const sent: string[] = []
  const profile = createAssetProfile(
    directory,
    () => new Worker(join(root, 'worker.cjs'), { workerData: { directory } }),
    undefined,
    async ({ body }) => {
      sent.push(body)
      if (sent.length > 1) {
        throw new Error('offline')
      }
      return {
        status: 200,
        body: JSON.stringify([
          {
            data: [
              {
                figi,
                name: 'Samsung Electronics',
                ticker: '005930',
                exchCode: 'KS',
                securityType: 'Common Stock',
                marketSector: 'Equity',
                compositeFIGI: null,
                shareClassFIGI: null
              }
            ]
          }
        ])
      }
    }
  )
  const session = profile.connect({
    scope,
    current: () => true,
    signal: new AbortController().signal,
    close: () => {}
  })!
  const { runWatchCommand } = await import('./watchlist-control')
  const add = async (name: string, ticker?: string, market = 'KRX', updateId?: string) => {
    const result = await runWatchCommand(
      session,
      {
        action: 'add',
        requestId: crypto.randomUUID(),
        selector: 'local',
        market,
        currency: 'KRW',
        name,
        ticker,
        updateId,
        expectedRevision: updateId ? 1 : undefined,
        lookup: ticker ? 'ticker' : undefined
      },
      async () => new Map(),
      true
    )
    if (!result.entries) {
      throw new Error('no entries')
    }
    return result.entries
  }
  try {
    const [first] = await add('005930')
    const [saved] = await add('삼성전자', '005930', 'KRX', first.id)
    expect(saved).toMatchObject({
      chartId: first.chartId,
      status: 'current',
      asset: { ticker: '005930', name: '삼성전자', candidate: { figi } }
    })
    expect(JSON.parse(sent[0])).toEqual([
      {
        idType: 'TICKER',
        idValue: '005930',
        currency: 'KRW',
        micCode: 'XKRX',
        marketSecDes: 'Equity',
        includeUnlistedEquities: false
      }
    ])
    for (const [name, ticker] of [
      ['SK하이닉스', '000660'],
      ['네이버', '035420'],
      ['카카오', '035720']
    ]) {
      expect((await add(name, ticker)).at(-1)).toMatchObject({
        status: 'manual',
        asset: { ticker, name }
      })
    }
    expect((await add('삼성전자', '005930', 'XNAS')).at(-1)?.chartId).not.toBe(first.chartId)
    const count = sent.length
    await session.request({
      action: 'search',
      grantId: session.grantId,
      kind: 'english-name',
      query: 'My private holdings',
      online: true
    })
    expect(sent).toHaveLength(count)
  } finally {
    await profile.close()
  }
  const reopened = open(directory)
  try {
    expect(await reopened.request({ action: 'read' })).toMatchObject({
      entries: [
        { status: 'current', asset: { ticker: '005930', name: '삼성전자' } },
        { asset: { ticker: '000660' } },
        { asset: { ticker: '035420' } },
        { asset: { ticker: '035720', name: '카카오' } },
        { asset: { ticker: '005930', market: 'XNAS' } }
      ]
    })
  } finally {
    await reopened.close()
  }
})

it('expands NASDAQ/XNAS searches across segment MICs, saves via choiceMatches, and reopens current offline', async () => {
  const directory = await mkdtemp(join(root, 'nasdaq-'))
  directories.add(directory)
  profileStorage(
    directory,
    () => new Worker(join(root, 'storage.cjs'), { workerData: { directory } })
  )
  const requestedMics: string[] = []
  const aaplFigi = 'BBG000B9Y5X2'
  const profile = createAssetProfile(
    directory,
    () => new Worker(join(root, 'worker.cjs'), { workerData: { directory } }),
    undefined,
    async ({ body }) => {
      const parsed: unknown = JSON.parse(body)
      const jobs = Array.isArray(parsed) ? parsed : []
      const mics = jobs.map((j) =>
        j && typeof j === 'object' && 'micCode' in j && typeof j.micCode === 'string'
          ? j.micCode
          : ''
      )
      requestedMics.push(...mics)
      return {
        status: 200,
        body: JSON.stringify(
          mics.map((micCode) =>
            micCode === 'XNGS'
              ? {
                  data: [
                    {
                      figi: aaplFigi,
                      name: 'APPLE INC',
                      ticker: 'AAPL',
                      exchCode: 'UW',
                      securityType: 'Common Stock',
                      marketSector: 'Equity',
                      compositeFIGI: null,
                      shareClassFIGI: null
                    }
                  ]
                }
              : { warning: 'No identifier found.' }
          )
        )
      }
    }
  )
  const session = profile.connect({
    scope,
    current: () => true,
    signal: new AbortController().signal,
    close: () => {}
  })!
  try {
    const found = await session.request({
      action: 'search',
      grantId: session.grantId,
      kind: 'ticker',
      query: 'AAPL',
      market: 'NASDAQ',
      online: true
    })
    expect(requestedMics).toEqual(['XNGS', 'XNMS', 'XNCM'])
    if (found?.action !== 'matches') {
      throw new Error('Expected matches')
    }
    expect(found.lookup).toBe('candidates')
    expect(found.matches).toHaveLength(1)
    expect(found.matches[0].candidate.figi).toBe(aaplFigi)
    const saved = await session.request({
      action: 'save',
      grantId: session.grantId,
      entry: { name: 'APPLE INC', ticker: 'AAPL', market: 'NASDAQ', currency: '' },
      token: found.matches[0].token
    })
    expect(saved).toMatchObject({
      action: 'list',
      entries: [{ status: 'current', asset: { ticker: 'AAPL', candidate: { figi: aaplFigi } } }]
    })
  } finally {
    await profile.close()
  }
  const reopened = open(directory)
  try {
    expect(await reopened.request({ action: 'read' })).toMatchObject({
      entries: [{ status: 'current', asset: { ticker: 'AAPL', candidate: { figi: aaplFigi } } }]
    })
  } finally {
    await reopened.close()
  }
})
