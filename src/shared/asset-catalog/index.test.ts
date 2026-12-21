import { expect, it } from 'vitest'
import { searchAssetCatalog, worldAssetAliases } from './index'

it('keeps private listings separate across markets and preserves zeroes and normalized names', () => {
  const row = {
    figi: 'BBG999999904',
    ticker: '000ZZ',
    name: '가상',
    exchCode: 'XX',
    marketSector: 'Equity',
    securityType: 'Common Stock',
    compositeFIGI: null,
    shareClassFIGI: 'BBG999999913',
    retrievedAt: '2026-01-01T00:00:00Z'
  }
  const rows = [row, { ...row, figi: 'BBG999999922', exchCode: 'YY' }]
  expect(searchAssetCatalog('000ZZ XX', 10, rows)).toEqual([row])
  expect(searchAssetCatalog('가상'.normalize('NFD'), 10, rows)).toEqual(rows)
  expect(searchAssetCatalog('BBG999999913', 10, rows)).toEqual(rows)
  expect(searchAssetCatalog('000ZZ')).toEqual([])
})

it('links catalog and workspace aliases without borrowing a ticker shared across markets', () => {
  const asset = { name: '光', market: 'X', ticker: 'LUX', currency: 'USD' }
  const candidate = {
    ...asset,
    figi: 'BBG999999904',
    name: 'Light',
    exchCode: 'X',
    marketSector: 'Equity',
    securityType: 'Common Stock',
    compositeFIGI: null,
    shareClassFIGI: null,
    retrievedAt: '2026-01-01T00:00:00Z'
  }
  const entries = [
    { id: '1', status: 'current' as const, asset: { ...asset, candidate } },
    {
      id: '2',
      status: 'manual' as const,
      asset: { ...asset, name: 'Other', ticker: 'lux', market: 'Y' }
    }
  ]
  expect(worldAssetAliases(entries)).toEqual([['光', 'Light', 'BBG999999904']])
  expect(worldAssetAliases([{ ...entries[0], refreshDue: true }])).toEqual([['光', 'LUX']])
})
