import { expect, it, beforeAll } from 'vitest'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { assetDatabase } from './database'
import { issuerFor, searchIssuerCatalog, prepareIssuers } from './issuers'
import { publicMapping, aliasHints, selectHint } from './identity-hints'
import { expandPublicQueries, listingQuery } from './public-lookup'
import { secMic, verifiedMic } from '../../../shared/loupist/venues'
import { listingIdentity } from './entity-ref'
import { normalizeAssetQuery, type AssetCandidate } from './openfigi'
import type { AssetLookup } from './index'
import { bindingLinks } from '../knowledge/identity-policy'
import { matchIdentity, WorldBindingAdapter } from '../knowledge/world-binding-adapter'

beforeAll(prepareIssuers)
it('sends only public structured identifiers and checks a venue independently', () => {
  const claim = { ticker: '000660', venue: 'XKRX', name: '개인 ## My Notes' }
  expect(publicMapping(claim)).toMatchObject({ value: '000660', micCode: 'XKRX', kind: 'ticker' })
  expect(JSON.stringify(publicMapping(claim))).not.toContain('Notes')
  for (const input of [
    { ...claim, ticker: 'SK하이닉스' },
    { ...claim, instrument: 'crypto' },
    { ...claim, network: 'SOL' },
    { ...claim, venue: 'XXXX' },
    { ...claim, ticker: 'SOL' },
    { ticker: 'ALONE' },
    { figi: '## My Notes' }
  ]) {
    expect(publicMapping(input)).toBeUndefined()
  }
  expect(verifiedMic({ exchCode: 'UW' })).toBe('XNAS')
  expect(verifiedMic({ exchCode: 'GY' }, 'XETR')).toBe('XETR')
  expect(verifiedMic({ exchCode: 'TT (Taiwan Stock Exchange)' }, 'XTAI')).toBe('XTAI')
  expect(listingQuery({ query: '0700', kind: 'ticker', market: 'XHKG' })?.value).toBe('700')
  expect(listingQuery({ query: '000660', kind: 'ticker', market: 'XKRX' })?.value).toBe('000660')
  expect(verifiedMic({ exchCode: 'UW' }, 'XNGS')).toBe('XNGS')
  expect(verifiedMic({ exchCode: 'UQ' }, 'XNMS')).toBe('XNMS')
  expect(verifiedMic({ exchCode: 'UR' }, 'XNCM')).toBe('XNCM')
  expect(verifiedMic({ exchCode: 'UW' }, 'XNMS')).not.toBe('XNMS')
  expect(verifiedMic({ micCode: 'XNGS', exchCode: 'UW' }, 'XNAS')).toBe('XNAS')
  expect(verifiedMic({ exchCode: 'US' })).toBeUndefined()
  expect(publicMapping({ isin: 'KR7000660001', venue: 'XKRX' })).toMatchObject({
    kind: 'isin',
    value: 'KR7000660001',
    micCode: 'XKRX',
    marketSector: 'Equity'
  })
  expect(publicMapping({ isin: 'KR7000660001', venue: 'XXXX' })).toBeUndefined()
  expect(publicMapping({ isin: 'KR7000660001' })).toMatchObject({
    kind: 'isin',
    value: 'KR7000660001',
    marketSector: 'Equity'
  })
  for (const [exchCode, mic] of Object.entries({
    KS: 'XKRX',
    LN: 'XLON',
    TT: 'XTAI',
    CT: 'XTSE',
    AT: 'XASX',
    SW: 'XSWX'
  })) {
    expect(verifiedMic({ exchCode }, mic)).toBe(mic)
  }
  expect(verifiedMic({ exchCode: 'KS' })).toBeUndefined()
  expect(verifiedMic({ exchCode: 'SW' }, 'XNAS')).toBeUndefined()
  expect(verifiedMic({ micCode: 'XKRX', exchCode: 'KQ' })).toBeUndefined()
})

it('reconciles listing aliases and SEC names without treating ambiguous vendor codes as venues', () => {
  expect(listingIdentity({ ticker: 'NYSE AMERICAN:ABC', mic: secMic('NYSE American') })).toEqual({
    ticker: 'ABC',
    market: 'XASE'
  })
  expect(listingIdentity({ ticker: 'NYSE:ABC', mic: secMic('Nasdaq') })).toBeUndefined()
  expect(listingIdentity({ ticker: '005930.KS' })).toEqual({ ticker: '005930', market: 'XKRX' })
  expect(verifiedMic({ exchCode: 'KS' })).toBeUndefined()
  expect(verifiedMic({ exchCode: 'KS' }, 'XKRX')).toBe('XKRX')
  expect(listingQuery({ query: 'ABC', market: 'KS' })).toBeUndefined()
  expect(listingQuery({ query: 'ABC', market: 'NYSE American' })?.micCode).toBe('XASE')
  expect(normalizeAssetQuery({ kind: 'english-name', value: 'Société Générale' }).value).toBe(
    'Société Générale'
  )
})

it('uses an overlapping strong key while rejecting contradictory classes, networks and affiliates', async () => {
  const a = { key: 'a', name: 'SK hynix' }
  const b = { key: 'b', name: '에스케이하이닉스' }
  expect(matchIdentity(a, b)).toBe('alias')
  const spelling = { key: 'c', name: 'Workspace alias' }
  expect(matchIdentity(spelling, b, bindingLinks([[spelling.name, a.name, 'merge']]))).toBe('alias')
  expect(issuerFor('000660')).toEqual(issuerFor(a.name))
  expect(await searchIssuerCatalog('애플')).toContainEqual(
    expect.objectContaining({ ticker: 'AAPL', mic: 'XNAS' })
  )
  for (const name of [
    'Samsung',
    'SK',
    'Hyundai',
    'SoftBank',
    'SOL',
    'SK hynix Semiconductor (China) Ltd.',
    'SK hynix Semiconductor(Chongqing) Ltd.'
  ]) {
    expect(issuerFor(name)).toBeUndefined()
  }
  const listing = { mic: 'XKRX', ticker: '005930' }
  const issuer = { key: 's', name: 'Samsung Electronics' }
  for (const ticker of ['005930', '005935']) {
    const security = { ...issuer, identifiers: { listing: { ...listing, ticker } } }
    expect(matchIdentity(issuer, security)).toBeUndefined()
    expect(matchIdentity(security, issuer)).toBeUndefined()
  }
  const figi = { level: 'trading_venue' as const, value: 'BBG000BCY388' }
  expect(
    matchIdentity({ ...a, identifiers: { figi, listing } }, { ...b, identifiers: { figi } })
  ).toBe('figi')
  expect(
    matchIdentity(
      { ...a, identifiers: { figi, listing } },
      { ...b, identifiers: { figi, listing: { ...listing, ticker: '005935' } } }
    )
  ).toBeUndefined()
  const ids = (network: string) => ({
    instrument: { category: 'crypto' as const, symbol: 'SOL', network }
  })
  expect(
    matchIdentity({ ...a, identifiers: ids('Solana') }, { ...b, identifiers: ids('Other') })
  ).toBeUndefined()
  expect(
    aliasHints([
      { ticker: '005930', mic: 'XKRX', name: 'Samsung Electronics', source: 'filing' },
      { ticker: '005935', mic: 'XKRX', name: 'Samsung Electronics', source: 'filing' }
    ]).flat()
  ).not.toContain('Samsung Electronics')
})

it('isolates cached public issuer hints by workspace and persists provider cooldown across reopen', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'issuer-hints-'))
  const meta = { op: 'hints' as const, scope: 'one' }
  const row = { name: 'New IPO', ticker: 'ASTR', mic: 'XNAS', source: 'filing' }
  const cooldown = Date.UTC(2100, 0, 1)
  let db = assetDatabase(dir)
  try {
    await db.run({ ...meta, items: [row] })
    await db.run({ ...meta, bucket: 'mapping', cooldown })
    db.close()
    db = assetDatabase(dir)
    expect(await db.run(meta)).toMatchObject({ hints: [row] })
    expect(await db.run({ ...meta, scope: 'two' })).toMatchObject({ hints: [] })
    expect(await db.run({ ...meta, scope: 'two', bucket: 'mapping' })).toMatchObject({
      retryAt: cooldown
    })
  } finally {
    db.close()
    await rm(dir, { recursive: true, force: true })
  }
})

it('late binds a public listing to a prior raw World subject and honors a later veto', () => {
  const names = aliasHints([
    {
      name: 'Aurora New Issue',
      ticker: 'AURX',
      mic: 'XNAS',
      source: 'openfigi',
      figi: 'BBG000BCY388'
    }
  ])
  const subjects = [
    { localWorldId: 'one', ref: { key: 'old', name: 'Aurora New Issue' }, observations: [] }
  ]
  const query = {
    key: 'new',
    name: 'AURX',
    identifiers: { figi: { value: 'BBG000BCY388', level: 'trading_venue' as const } }
  }
  expect(new WorldBindingAdapter(subjects).resolveEntity(query).status).toBe('unbound')
  const links = bindingLinks([], names)
  expect(new WorldBindingAdapter(subjects, [], links).resolveEntity(query)).toMatchObject({
    status: 'bound',
    localWorldId: 'one'
  })
  const veto = bindingLinks([['Aurora New Issue', 'AURX', 'split']], names)
  expect(new WorldBindingAdapter(subjects, [], veto).resolveEntity(query).status).toBe('unbound')
})

it('selects a unique verified listing hint from multi-venue ISIN and expanded Nasdaq replies', () => {
  const mkEvidence = (candidates: Partial<AssetCandidate>[]): AssetLookup => ({
    status: 'candidates',
    evidence: {
      source: 'openfigi',
      revision: 1,
      asOf: 0,
      expiresAt: 0,
      stale: false,
      partial: false,
      refreshDue: false,
      candidates: candidates.map((c) => ({
        figi: '',
        name: null,
        ticker: null,
        exchCode: null,
        compositeFIGI: null,
        shareClassFIGI: null,
        marketSector: 'Equity',
        securityType: 'Common Stock',
        ...c
      }))
    }
  })
  const isinQuery = {
    kind: 'isin' as const,
    value: 'KR7000660001',
    marketSector: 'Equity' as const
  }
  expect(
    selectHint(isinQuery, [
      {
        sub: normalizeAssetQuery(isinQuery),
        result: mkEvidence([
          { figi: 'BBG000GQVT51', name: 'SK HYNIX INC', ticker: '000660', exchCode: 'KS' },
          { figi: 'BBG000GQVTN1', name: 'SK HYNIX INC', ticker: '000660', exchCode: 'KP' },
          { figi: 'BBG00JS04LN1', name: 'SK HYNIX INC', ticker: '00066KRW', exchCode: 'EO' }
        ])
      }
    ])
  ).toEqual({
    name: 'SK HYNIX INC',
    ticker: '000660',
    mic: 'XKRX',
    source: 'openfigi',
    figi: 'BBG000GQVTN1',
    isin: 'KR7000660001'
  })
  const usIsin = { kind: 'isin' as const, value: 'US0378331005', marketSector: 'Equity' as const }
  expect(
    selectHint(usIsin, [
      {
        sub: normalizeAssetQuery(usIsin),
        result: mkEvidence([
          { figi: 'BBG000B9Y5X2', name: 'APPLE INC', ticker: 'AAPL', exchCode: 'UW' },
          { figi: 'BBG000B9XVV8', name: 'APPLE INC', ticker: 'AAPL', exchCode: 'UN' }
        ])
      }
    ])
  ).toBeUndefined()
  const aaplQuery = {
    kind: 'ticker' as const,
    value: 'AAPL',
    micCode: 'XNAS',
    marketSector: 'Equity' as const
  }
  const subs = expandPublicQueries({ ...normalizeAssetQuery(aaplQuery), kind: aaplQuery.kind })
  expect(subs.map((s) => s.micCode)).toEqual(['XNGS', 'XNMS', 'XNCM'])
  expect(
    selectHint(aaplQuery, [
      {
        sub: subs[0],
        result: mkEvidence([
          { figi: 'BBG000B9Y5X2', name: 'APPLE INC', ticker: 'AAPL', exchCode: 'UW' }
        ])
      },
      { sub: subs[1], result: { status: 'miss', asOf: 0, expiresAt: 0 } },
      { sub: subs[2], result: { status: 'miss', asOf: 0, expiresAt: 0 } }
    ])
  ).toEqual({
    name: 'APPLE INC',
    ticker: 'AAPL',
    mic: 'XNAS',
    source: 'openfigi',
    figi: 'BBG000B9Y5X2',
    isin: undefined
  })
})
